import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, requireAuth, type AuthUser } from '../context.js';
import { isUniqueViolation, type DbLike } from '../db.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { ContentInput, ContentType, VersionInput, validateStructure } from '../lib/contentSchema.js';
import { idParams, pagination, parse, uuid } from '../lib/validation.js';
import { iso, likePattern, offset, pageOf, titleKey } from '../lib/util.js';

const ListQuery = z.strictObject({
  ...pagination,
  type: ContentType.optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  ownerId: uuid.optional(),
});
const VersionsQuery = z.strictObject({ ...pagination });
const ContentState = z.strictObject({ status: z.enum(['draft', 'published', 'archived']) });

const CONTENT_SELECT = `
  SELECT c.*, u.name AS owner_name, lv.id AS latest_version_id, lv.version AS latest_version
    FROM content c
    JOIN app_user u ON u.id = c.owner_id
    JOIN LATERAL (SELECT id, version FROM content_version v WHERE v.content_id = c.id ORDER BY version DESC LIMIT 1) lv ON true`;

function serializeContent(c: any) {
  return {
    id: c.id,
    owner: { id: c.owner_id, name: c.owner_name },
    type: c.type,
    title: c.title,
    status: c.status,
    latestVersionId: c.latest_version_id,
    latestVersion: c.latest_version,
    createdAt: iso(c.created_at),
  };
}

/** Versión completa con claves: solo para propietario o admin, nunca para estudiantes. */
export function serializeVersionFull(v: any, type: string) {
  return {
    id: v.id,
    contentId: v.content_id,
    type,
    version: v.version,
    title: v.title,
    body: v.body,
    sources: v.source_urls,
    questions: v.questions,
    answerKeys: v.answer_keys,
    createdAt: iso(v.created_at),
  };
}

async function ownedContent(db: DbLike, req: FastifyRequest, u: AuthUser, contentId: string, lock = false) {
  const c = await db.one(`SELECT * FROM content WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [contentId]);
  if (!c) throw notFound();
  if (c.owner_id !== u.id && u.role !== 'admin') throw notFound();
  if (u.role === 'admin' && c.owner_id !== u.id) await audit(db, req, `admin_${req.method.toLowerCase()}`, 'content', contentId);
  return c;
}

function titleConflict() {
  return conflict('TITLE_TAKEN', 'Ya tiene un contenido no archivado con ese título.', [{ field: 'title', issue: 'Duplicado' }]);
}

export default async function contentRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.get('/contents', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const q = parse(ListQuery, req.query);
    const params: unknown[] = [];
    const conds: string[] = [];
    if (u.role === 'teacher') {
      params.push(u.id);
      conds.push(`c.owner_id = $${params.length}`);
    } else if (q.ownerId) {
      params.push(q.ownerId);
      conds.push(`c.owner_id = $${params.length}`);
    }
    if (q.type) {
      params.push(q.type);
      conds.push(`c.type = $${params.length}`);
    }
    if (q.status) {
      params.push(q.status);
      conds.push(`c.status = $${params.length}`);
    }
    if (q.q) {
      params.push(likePattern(q.q));
      conds.push(`c.title ILIKE $${params.length}`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const total = await ctx.db.one(`SELECT count(*) AS n FROM content c ${where}`, params);
    const rows = await ctx.db.query(
      `${CONTENT_SELECT} ${where} ORDER BY c.created_at DESC, c.id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    return pageOf(rows.map(serializeContent), total.n, q.page, q.pageSize);
  });

  app.post('/contents', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const input = parse(ContentInput, req.body);
    validateStructure(input.type, input.questions, input.answerKeys);
    const out = await ctx.db.tx(async (tx) => {
      let c;
      try {
        c = await tx.savepoint(() =>
          tx.one(`INSERT INTO content (owner_id, type, title, title_key) VALUES ($1,$2,$3,$4) RETURNING *`, [
            u.id,
            input.type,
            input.title,
            titleKey(input.title),
          ]),
        );
      } catch (err) {
        if (isUniqueViolation(err, 'content_owner_title_idx')) throw titleConflict();
        throw err;
      }
      const v = await tx.one(
        `INSERT INTO content_version (content_id, version, title, body, source_urls, questions, answer_keys)
         VALUES ($1, 1, $2, $3, $4, $5, $6) RETURNING *`,
        [c.id, input.title, input.body, JSON.stringify(input.sources), JSON.stringify(input.questions), JSON.stringify(input.answerKeys)],
      );
      return { content: await tx.one(`${CONTENT_SELECT} WHERE c.id = $1`, [c.id]), version: v };
    });
    return reply.status(201).send({ ...serializeContent(out.content), version: serializeVersionFull(out.version, input.type) });
  });

  app.get('/contents/:contentId', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { contentId } = parse(idParams('contentId'), req.params);
    await ownedContent(ctx.db, req, u, contentId);
    const c = await ctx.db.one(`${CONTENT_SELECT} WHERE c.id = $1`, [contentId]);
    const v = await ctx.db.one(`SELECT * FROM content_version WHERE id = $1`, [c.latest_version_id]);
    return { ...serializeContent(c), version: serializeVersionFull(v, c.type) };
  });

  app.get('/contents/:contentId/versions', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { contentId } = parse(idParams('contentId'), req.params);
    const q = parse(VersionsQuery, req.query);
    const c = await ownedContent(ctx.db, req, u, contentId);
    const total = await ctx.db.one(`SELECT count(*) AS n FROM content_version WHERE content_id = $1`, [contentId]);
    const rows = await ctx.db.query(
      `SELECT * FROM content_version WHERE content_id = $1 ORDER BY version DESC LIMIT $2 OFFSET $3`,
      [contentId, q.pageSize, offset(q.page, q.pageSize)],
    );
    return pageOf(rows.map((v) => serializeVersionFull(v, c.type)), total.n, q.page, q.pageSize);
  });

  app.post('/contents/:contentId/versions', async (req, reply) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { contentId } = parse(idParams('contentId'), req.params);
    const input = parse(VersionInput, req.body);
    const out = await ctx.db.tx(async (tx) => {
      const c = await ownedContent(tx, req, u, contentId, true);
      if (input.type && input.type !== c.type) {
        throw unprocessable('El tipo de contenido no puede cambiar.', [{ field: 'type', issue: 'Inmutable' }]);
      }
      if (c.status === 'archived') throw conflict('CONTENT_ARCHIVED', 'El contenido está archivado.');
      validateStructure(c.type, input.questions, input.answerKeys);
      try {
        await tx.savepoint(() =>
          tx.query(`UPDATE content SET title = $2, title_key = $3 WHERE id = $1`, [contentId, input.title, titleKey(input.title)]),
        );
      } catch (err) {
        if (isUniqueViolation(err, 'content_owner_title_idx')) throw titleConflict();
        throw err;
      }
      // La fila de content está bloqueada: la secuencia de versión no tiene carreras.
      const v = await tx.one(
        `INSERT INTO content_version (content_id, version, title, body, source_urls, questions, answer_keys)
         SELECT $1, COALESCE(max(version), 0) + 1, $2, $3, $4, $5, $6 FROM content_version WHERE content_id = $1
         RETURNING *`,
        [contentId, input.title, input.body, JSON.stringify(input.sources), JSON.stringify(input.questions), JSON.stringify(input.answerKeys)],
      );
      return { v, type: c.type };
    });
    return reply.status(201).send(serializeVersionFull(out.v, out.type));
  });

  app.patch('/contents/:contentId', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { contentId } = parse(idParams('contentId'), req.params);
    const { status } = parse(ContentState, req.body);
    const row = await ctx.db.tx(async (tx) => {
      const c = await ownedContent(tx, req, u, contentId, true);
      if (c.status === status) return tx.one(`${CONTENT_SELECT} WHERE c.id = $1`, [contentId]);
      // Transiciones: draft→published|archived, published→archived, archived→draft.
      const allowed: Record<string, string[]> = { draft: ['published', 'archived'], published: ['archived'], archived: ['draft'] };
      if (!allowed[c.status]!.includes(status)) {
        throw conflict('INVALID_TRANSITION', `No se puede pasar de ${c.status} a ${status}.`);
      }
      try {
        await tx.savepoint(() => tx.query(`UPDATE content SET status = $2 WHERE id = $1`, [contentId, status]));
      } catch (err) {
        if (isUniqueViolation(err, 'content_owner_title_idx')) throw titleConflict();
        throw err;
      }
      await audit(tx, req, `content_${status}`, 'content', contentId);
      return tx.one(`${CONTENT_SELECT} WHERE c.id = $1`, [contentId]);
    });
    return serializeContent(row);
  });
}
