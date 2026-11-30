import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, requireAuth } from '../context.js';
import { isUniqueViolation } from '../db.js';
import { conflict, notFound } from '../errors.js';
import { httpsUrl, idParams, isoDate, nonEmpty, pagination, parse, requireNonEmpty } from '../lib/validation.js';
import { likePattern, offset, pageOf } from '../lib/util.js';
import { revokeAllSessions } from './auth.js';
import { attachScopes, PROJECT_TYPES, TECHNICAL_ROLES } from './norms.js';
import { serializeLegal, serializeNorm, serializePrivacyRequest, serializeUser } from './serializers.js';

const UserQuery = z.strictObject({
  ...pagination,
  q: z.string().trim().min(1).max(200).optional(),
  role: z.enum(['student', 'teacher', 'admin']).optional(),
  status: z.enum(['active', 'suspended', 'closed']).optional(),
});
const AdminUserUpdate = z.strictObject({
  role: z.enum(['student', 'teacher', 'admin']).optional(),
  status: z.enum(['active', 'suspended', 'closed']).optional(),
});
const NormInput = z.strictObject({
  title: nonEmpty(200),
  summary: nonEmpty(10000),
  officialUrl: httpsUrl,
  reviewedAt: isoDate,
  status: z.enum(['active', 'archived']).default('active'),
  technicalRoles: z.array(z.enum(TECHNICAL_ROLES)).min(1).max(3),
  projectTypes: z.array(z.enum(PROJECT_TYPES)).min(1).max(2),
});
const LegalInput = z.strictObject({
  type: z.enum(['privacy', 'terms']),
  version: nonEmpty(200),
  title: nonEmpty(500),
  // Texto original revisado; la API no genera ni modifica textos legales.
  body: z.string().min(1).max(500000),
});
const PrivacyQuery = z.strictObject({
  ...pagination,
  status: z.enum(['received', 'in_review', 'resolved', 'rejected']).optional(),
  type: z.enum(['access', 'rectification', 'cancellation', 'opposition', 'revocation', 'portability']).optional(),
});
const PrivacyRequestUpdate = z.strictObject({
  status: z.enum(['received', 'in_review', 'resolved', 'rejected']).optional(),
  response: z.string().trim().min(1).max(10000).optional(),
});

const USER_COLS = `id, name, email, role, status, email_verified_at, student_number, institution_domain, created_at`;

export default async function adminRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.get('/admin/users', async (req) => {
    requireAuth(req, ['admin']);
    const q = parse(UserQuery, req.query);
    const params: unknown[] = [];
    const conds: string[] = [];
    if (q.q) {
      params.push(likePattern(q.q), q.q);
      conds.push(`(name ILIKE $${params.length - 1} OR email ILIKE $${params.length - 1} OR student_number = $${params.length})`);
    }
    if (q.role) {
      params.push(q.role);
      conds.push(`role = $${params.length}`);
    }
    if (q.status) {
      params.push(q.status);
      conds.push(`status = $${params.length}`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const total = await ctx.db.one(`SELECT count(*) AS n FROM app_user ${where}`, params);
    const rows = await ctx.db.query(
      `SELECT ${USER_COLS} FROM app_user ${where} ORDER BY created_at DESC, id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(rows.map(serializeUser), total.n, q.page, q.pageSize);
  });

  app.patch('/admin/users/:userId', async (req) => {
    requireAuth(req, ['admin']);
    const { userId } = parse(idParams('userId'), req.params);
    const input = parse(AdminUserUpdate, req.body);
    requireNonEmpty(input);
    const row = await ctx.db.tx(async (tx) => {
      // Serializa cambios administrativos para proteger la regla del último admin.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('ethicode:admin-users'))`);
      const target = await tx.one(`SELECT * FROM app_user WHERE id = $1 FOR UPDATE`, [userId]);
      if (!target) throw notFound();
      const role = input.role ?? target.role;
      const status = input.status ?? target.status;
      const roleChanged = role !== target.role;
      const statusChanged = status !== target.status;
      if (!roleChanged && !statusChanged) return target;

      if (target.role === 'admin' && target.status === 'active' && (role !== 'admin' || status !== 'active')) {
        const others = await tx.one(`SELECT count(*) AS n FROM app_user WHERE role = 'admin' AND status = 'active' AND id <> $1`, [userId]);
        if (others.n === 0) throw conflict('LAST_ADMIN', 'No se puede retirar al último administrador activo.');
      }
      if (roleChanged && target.role === 'teacher') {
        const c = await tx.one(`SELECT count(*) AS n FROM classroom WHERE teacher_id = $1 AND status = 'active'`, [userId]);
        if (c.n > 0) throw conflict('TEACHER_HAS_ACTIVE_CLASSES', 'El profesor tiene clases activas; archívelas antes de cambiar su rol.');
      }
      if (roleChanged && target.role === 'student') {
        const e = await tx.one(`SELECT count(*) AS n FROM enrollment WHERE student_id = $1 AND status = 'active'`, [userId]);
        if (e.n > 0) throw conflict('STUDENT_HAS_ACTIVE_ENROLLMENTS', 'El estudiante tiene inscripciones activas; retírelas antes de cambiar su rol.');
      }
      const updated = await tx.one(
        `UPDATE app_user SET role = $2, status = $3,
                closed_at = CASE WHEN $3 = 'closed' THEN COALESCE(closed_at, now()) ELSE NULL END
          WHERE id = $1 RETURNING ${USER_COLS}`,
        [userId, role, status],
      );
      // Cambio de rol o suspensión revoca sesiones.
      await revokeAllSessions(tx, userId);
      if (roleChanged) await audit(tx, req, `user_role_${role}`, 'app_user', userId);
      if (statusChanged) await audit(tx, req, `user_status_${status}`, 'app_user', userId);
      return updated;
    });
    return serializeUser(row);
  });

  async function writeNorm(tx: any, normId: string, input: z.infer<typeof NormInput>) {
    await tx.query(`DELETE FROM norm_scope WHERE norm_id = $1`, [normId]);
    // Producto cartesiano roles × proyectos.
    for (const r of new Set(input.technicalRoles)) {
      for (const p of new Set(input.projectTypes)) {
        await tx.query(`INSERT INTO norm_scope (norm_id, technical_role, project_type) VALUES ($1,$2,$3)`, [normId, r, p]);
      }
    }
    const n = await tx.one(`SELECT * FROM norm WHERE id = $1`, [normId]);
    await attachScopes(tx, [n]);
    return n;
  }

  app.post('/admin/norms', async (req, reply) => {
    requireAuth(req, ['admin']);
    const input = parse(NormInput, req.body);
    const n = await ctx.db.tx(async (tx) => {
      const row = await tx.one(
        `INSERT INTO norm (title, summary, official_url, reviewed_at, status) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [input.title, input.summary, input.officialUrl, input.reviewedAt, input.status],
      );
      await audit(tx, req, 'norm_create', 'norm', row.id);
      return writeNorm(tx, row.id, input);
    });
    return reply.status(201).send(serializeNorm(n));
  });

  app.put('/admin/norms/:normId', async (req) => {
    requireAuth(req, ['admin']);
    const { normId } = parse(idParams('normId'), req.params);
    const input = parse(NormInput, req.body);
    const n = await ctx.db.tx(async (tx) => {
      const row = await tx.one(
        `UPDATE norm SET title = $2, summary = $3, official_url = $4, reviewed_at = $5, status = $6 WHERE id = $1 RETURNING id`,
        [normId, input.title, input.summary, input.officialUrl, input.reviewedAt, input.status],
      );
      if (!row) throw notFound();
      await audit(tx, req, 'norm_update', 'norm', normId);
      return writeNorm(tx, normId, input);
    });
    return serializeNorm(n);
  });

  app.post('/admin/legal-documents', async (req, reply) => {
    requireAuth(req, ['admin']);
    const input = parse(LegalInput, req.body);
    const doc = await ctx.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('ethicode:legal:' || $1))`, [input.type]);
      await tx.query(`UPDATE legal_document SET is_current = false WHERE type = $1 AND is_current`, [input.type]);
      try {
        const d = await tx.savepoint(() =>
          tx.one(`INSERT INTO legal_document (type, version, title, body) VALUES ($1,$2,$3,$4) RETURNING *`, [
            input.type,
            input.version,
            input.title,
            input.body,
          ]),
        );
        await audit(tx, req, 'legal_publish', 'legal_document', d!.id);
        return d;
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict('LEGAL_VERSION_EXISTS', 'Ya existe esa versión para este tipo de documento.');
        throw err;
      }
    });
    return reply.status(201).send(serializeLegal(doc));
  });

  app.get('/admin/privacy-requests', async (req) => {
    requireAuth(req, ['admin']);
    const q = parse(PrivacyQuery, req.query);
    const params: unknown[] = [];
    const conds: string[] = [];
    if (q.status) {
      params.push(q.status);
      conds.push(`status = $${params.length}`);
    }
    if (q.type) {
      params.push(q.type);
      conds.push(`type = $${params.length}`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const total = await ctx.db.one(`SELECT count(*) AS n FROM privacy_request ${where}`, params);
    const rows = await ctx.db.query(
      `SELECT * FROM privacy_request ${where} ORDER BY created_at DESC, id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(rows.map(serializePrivacyRequest), total.n, q.page, q.pageSize);
  });

  app.patch('/admin/privacy-requests/:requestId', async (req) => {
    requireAuth(req, ['admin']);
    const { requestId } = parse(idParams('requestId'), req.params);
    const input = parse(PrivacyRequestUpdate, req.body);
    requireNonEmpty(input);
    // Resolver no ejecuta borrado físico: se aplica el procedimiento de retención aprobado por separado.
    const row = await ctx.db.tx(async (tx) => {
      const cur = await tx.one(`SELECT * FROM privacy_request WHERE id = $1 FOR UPDATE`, [requestId]);
      if (!cur) throw notFound();
      if (cur.closed_at && input.status && !['resolved', 'rejected'].includes(input.status)) {
        throw conflict('REQUEST_CLOSED', 'La solicitud ya está cerrada.');
      }
      const status = input.status ?? cur.status;
      const r = await tx.one(
        `UPDATE privacy_request SET status = $2, response = COALESCE($3, response),
                closed_at = CASE WHEN $2 IN ('resolved','rejected') THEN COALESCE(closed_at, now()) ELSE NULL END
          WHERE id = $1 RETURNING *`,
        [requestId, status, input.response ?? null],
      );
      await audit(tx, req, `privacy_request_${status}`, 'privacy_request', requestId);
      return r;
    });
    return serializePrivacyRequest(row);
  });
}
