import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbLike } from '../db.js';
import { notFound } from '../errors.js';
import { idParams, pagination, parse } from '../lib/validation.js';
import { likePattern, offset, pageOf } from '../lib/util.js';
import { serializeNorm } from './serializers.js';

export const TECHNICAL_ROLES = ['backend', 'data_ai', 'architecture'] as const;
export const PROJECT_TYPES = ['cloud_microservices', 'monolith'] as const;

const NormQuery = z.strictObject({
  ...pagination,
  technicalRole: z.enum(TECHNICAL_ROLES).optional(),
  projectType: z.enum(PROJECT_TYPES).optional(),
  q: z.string().trim().min(1).max(200).optional(),
});

export async function attachScopes(db: DbLike, norms: any[]) {
  if (!norms.length) return norms;
  const scopes = await db.query(
    `SELECT norm_id, technical_role, project_type FROM norm_scope WHERE norm_id = ANY($1::uuid[]) ORDER BY technical_role, project_type`,
    [norms.map((n) => n.id)],
  );
  for (const n of norms) n.scopes = scopes.filter((s) => s.norm_id === n.id);
  return norms;
}

export default async function normRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  // RN-03: consulta pública, sin prerrequisitos.
  app.get('/norms', async (req) => {
    const q = parse(NormQuery, req.query);
    const params: unknown[] = [];
    const conds = [`n.status = 'active'`];
    // Filtros combinados con AND: intersección de rol técnico y tipo de proyecto.
    if (q.technicalRole || q.projectType) {
      const sub: string[] = [];
      if (q.technicalRole) {
        params.push(q.technicalRole);
        sub.push(`s.technical_role = $${params.length}`);
      }
      if (q.projectType) {
        params.push(q.projectType);
        sub.push(`s.project_type = $${params.length}`);
      }
      conds.push(`EXISTS (SELECT 1 FROM norm_scope s WHERE s.norm_id = n.id AND ${sub.join(' AND ')})`);
    }
    if (q.q) {
      params.push(likePattern(q.q));
      conds.push(`(n.title ILIKE $${params.length} OR n.summary ILIKE $${params.length})`);
    }
    const where = conds.join(' AND ');
    const total = await ctx.db.one(`SELECT count(*) AS n FROM norm n WHERE ${where}`, params);
    const rows = await ctx.db.query(
      `SELECT n.* FROM norm n WHERE ${where} ORDER BY n.created_at DESC, n.id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    await attachScopes(ctx.db, rows);
    // Sin resultados: 200 con items=[] y total=0; la UI muestra el mensaje RF-06.
    return pageOf(rows.map(serializeNorm), total.n, q.page, q.pageSize);
  });

  app.get('/norms/:normId', async (req) => {
    const { normId } = parse(idParams('normId'), req.params);
    const n = await ctx.db.one(`SELECT * FROM norm WHERE id = $1 AND status = 'active'`, [normId]);
    if (!n) throw notFound();
    await attachScopes(ctx.db, [n]);
    return serializeNorm(n);
  });
}
