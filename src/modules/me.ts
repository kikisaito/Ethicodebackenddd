import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, clearSessionCookie, requireAuth } from '../context.js';
import { isUniqueViolation } from '../db.js';
import { conflict, notFound, unauthorized, unprocessable } from '../errors.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { nonEmpty, pagination, parse, password, requireNonEmpty, uuid } from '../lib/validation.js';
import { emailDomain, offset, pageOf } from '../lib/util.js';
import { revokeAllSessions } from './auth.js';
import { serializeLegal, serializePrivacyRequest, serializeUser } from './serializers.js';

const ProfileUpdate = z.strictObject({
  name: nonEmpty(200).optional(),
  studentNumber: z.string().trim().regex(/^[0-9]{6,20}$/, 'La matrícula debe tener de 6 a 20 dígitos').nullable().optional(),
});
const PasswordChange = z.strictObject({ currentPassword: z.string().min(1).max(128), newPassword: password });
const Preferences = z.strictObject({ notifications: z.boolean(), anonymousStatistics: z.boolean() });
const ConsentInput = z.strictObject({ documentId: uuid });
const PrivacyRequestInput = z.strictObject({
  type: z.enum(['access', 'rectification', 'cancellation', 'opposition', 'revocation', 'portability']),
  // No solicitar ni aceptar documentos de identidad: solo texto descriptivo.
  description: nonEmpty(4000),
});
const ListQuery = z.strictObject({ ...pagination });

const USER_COLS = `id, name, email, role, status, email_verified_at, student_number, institution_domain, created_at`;

export default async function meRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.get('/me', async (req) => {
    const u = requireAuth(req);
    return serializeUser(await ctx.db.one(`SELECT ${USER_COLS} FROM app_user WHERE id = $1`, [u.id]));
  });

  app.patch('/me', async (req) => {
    const u = requireAuth(req);
    const input = parse(ProfileUpdate, req.body);
    requireNonEmpty(input);

    const sets: string[] = [];
    const params: unknown[] = [u.id];
    if (input.name !== undefined) {
      params.push(input.name);
      sets.push(`name = $${params.length}`);
    }
    if (input.studentNumber !== undefined) {
      if (input.studentNumber === null) {
        sets.push(`student_number = NULL, institution_domain = NULL`);
      } else {
        const domain = emailDomain(u.email);
        const d = await ctx.db.one(`SELECT domain FROM institution_domain WHERE domain = $1 AND active`, [domain]);
        if (!d) {
          throw unprocessable('La matrícula solo se admite con un correo del dominio institucional reconocido.', [
            { field: 'studentNumber', issue: 'Dominio de correo no institucional' },
          ]);
        }
        params.push(domain, input.studentNumber);
        sets.push(`institution_domain = $${params.length - 1}, student_number = $${params.length}`);
      }
    }
    try {
      const row = await ctx.db.one(`UPDATE app_user SET ${sets.join(', ')} WHERE id = $1 RETURNING ${USER_COLS}`, params);
      return serializeUser(row);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('STUDENT_NUMBER_TAKEN', 'La matrícula ya está registrada en este dominio.');
      throw err;
    }
  });

  app.post('/me/change-password', async (req, reply) => {
    const u = requireAuth(req);
    const input = parse(PasswordChange, req.body);
    const row = await ctx.db.one(`SELECT password_hash FROM app_user WHERE id = $1`, [u.id]);
    if (!(await verifyPassword(row.password_hash, input.currentPassword))) {
      throw unauthorized('La contraseña actual es incorrecta.');
    }
    const hash = await hashPassword(input.newPassword);
    await ctx.db.tx(async (tx) => {
      await tx.query(`UPDATE app_user SET password_hash = $2 WHERE id = $1`, [u.id, hash]);
      await revokeAllSessions(tx, u.id);
      await audit(tx, req, 'password_change', 'app_user', u.id);
    });
    clearSessionCookie(reply, ctx.config);
    return { message: 'Contraseña actualizada. Inicie sesión de nuevo.' };
  });

  app.get('/me/preferences', async (req) => {
    const u = requireAuth(req);
    const p = await ctx.db.one(`SELECT notifications, anonymous_statistics FROM user_preference WHERE user_id = $1`, [u.id]);
    return { notifications: p?.notifications ?? false, anonymousStatistics: p?.anonymous_statistics ?? false };
  });

  app.put('/me/preferences', async (req) => {
    const u = requireAuth(req);
    const input = parse(Preferences, req.body);
    const p = await ctx.db.one(
      `INSERT INTO user_preference (user_id, notifications, anonymous_statistics) VALUES ($1,$2,$3)
       ON CONFLICT (user_id) DO UPDATE SET notifications = EXCLUDED.notifications, anonymous_statistics = EXCLUDED.anonymous_statistics
       RETURNING notifications, anonymous_statistics`,
      [u.id, input.notifications, input.anonymousStatistics],
    );
    return { notifications: p.notifications, anonymousStatistics: p.anonymous_statistics };
  });

  app.get('/legal-documents', async () => {
    const docs = await ctx.db.query(`SELECT * FROM legal_document WHERE is_current ORDER BY type`);
    return { items: docs.map((d) => serializeLegal(d)) };
  });

  app.get('/me/consents', async (req) => {
    const u = requireAuth(req);
    const q = parse(ListQuery, req.query);
    const [rows, total] = await Promise.all([
      ctx.db.query(
        `SELECT c.id, c.created_at, d.id AS document_id, d.type, d.version, d.title, d.is_current
           FROM consent c JOIN legal_document d ON d.id = c.document_id
          WHERE c.user_id = $1 ORDER BY c.created_at DESC, c.id LIMIT $2 OFFSET $3`,
        [u.id, q.pageSize, offset(q.page, q.pageSize)],
      ),
      ctx.db.one(`SELECT count(*) AS n FROM consent WHERE user_id = $1`, [u.id]),
    ]);
    return pageOf(
      rows.map((r) => ({
        id: r.id,
        acceptedAt: r.created_at.toISOString(),
        document: { id: r.document_id, type: r.type, version: r.version, title: r.title, isCurrent: r.is_current },
      })),
      total.n,
      q.page,
      q.pageSize,
    );
  });

  app.post('/me/consents', async (req, reply) => {
    const u = requireAuth(req);
    const { documentId } = parse(ConsentInput, req.body);
    const doc = await ctx.db.one(`SELECT id FROM legal_document WHERE id = $1 AND is_current`, [documentId]);
    if (!doc) throw notFound('Documento legal vigente no encontrado.');
    const inserted = await ctx.db.one(
      `INSERT INTO consent (user_id, document_id) VALUES ($1,$2) ON CONFLICT (user_id, document_id) DO NOTHING RETURNING id, created_at`,
      [u.id, documentId],
    );
    const row = inserted ?? (await ctx.db.one(`SELECT id, created_at FROM consent WHERE user_id = $1 AND document_id = $2`, [u.id, documentId]));
    return reply.status(inserted ? 201 : 200).send({ id: row.id, documentId, acceptedAt: row.created_at.toISOString() });
  });

  app.post('/me/privacy-requests', async (req, reply) => {
    const u = requireAuth(req);
    const input = parse(PrivacyRequestInput, req.body);
    const row = await ctx.db.tx(async (tx) => {
      const r = await tx.one(`INSERT INTO privacy_request (user_id, type, description) VALUES ($1,$2,$3) RETURNING *`, [
        u.id,
        input.type,
        input.description,
      ]);
      await audit(tx, req, 'privacy_request_create', 'privacy_request', r.id);
      return r;
    });
    return reply.status(201).send(serializePrivacyRequest(row));
  });

  app.get('/me/privacy-requests', async (req) => {
    const u = requireAuth(req);
    const q = parse(ListQuery, req.query);
    const [rows, total] = await Promise.all([
      ctx.db.query(`SELECT * FROM privacy_request WHERE user_id = $1 ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`, [
        u.id,
        q.pageSize,
        offset(q.page, q.pageSize),
      ]),
      ctx.db.one(`SELECT count(*) AS n FROM privacy_request WHERE user_id = $1`, [u.id]),
    ]);
    return pageOf(rows.map(serializePrivacyRequest), total.n, q.page, q.pageSize);
  });
}
