import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../context.js';
import { NORM_CATALOG, PROJECT_TYPES, TECHNICAL_ROLES, type Norm } from '../catalog/norms.js';
import { conflict, notFound } from '../errors.js';
import { idParams, pagination, parse } from '../lib/validation.js';
import { offset, pageOf } from '../lib/util.js';

const NormQuery = z.strictObject({
  ...pagination,
  technicalRole: z.enum(TECHNICAL_ROLES).optional(),
  projectType: z.enum(PROJECT_TYPES).optional(),
  q: z.string().trim().min(1).max(200).optional(),
});

export default async function normRoutes(app: FastifyInstance, options: { catalog?: readonly Norm[] } = {}) {
  // Orden por UUID: independiente del locale y de las fechas de revisión.
  const catalog = [...(options.catalog ?? NORM_CATALOG)].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  app.get('/norms', async (req) => {
    const q = parse(NormQuery, req.query);
    const search = q.q?.toLowerCase();
    const filtered = catalog.filter((n) => n.status === 'active'
      && (!search || n.title.toLowerCase().includes(search) || n.summary.toLowerCase().includes(search))
      && (!(q.technicalRole || q.projectType) || n.scopes.some((s) =>
        (!q.technicalRole || s.technicalRole === q.technicalRole)
        && (!q.projectType || s.projectType === q.projectType))));
    const start = offset(q.page, q.pageSize);
    return pageOf(filtered.slice(start, start + q.pageSize), filtered.length, q.page, q.pageSize);
  });

  app.get('/norms/:normId', async (req) => {
    const { normId } = parse(idParams('normId'), req.params);
    const norm = catalog.find((n) => n.id === normId.toLowerCase() && n.status === 'active');
    if (!norm) throw notFound();
    return norm;
  });

  // Registrar solo las bajas del CRUD de normativas, no el módulo administrativo.
  // Se mantienen autenticación de administrador, Origin y CSRF.
  for (const url of ['/admin/norms', '/admin/norms/:normId']) {
    app.route({
      method: ['POST', 'PUT', 'PATCH', 'DELETE'],
      url,
      handler: async (req) => {
        requireAuth(req, ['admin']);
        if (url.includes(':normId')) parse(idParams('normId'), req.params);
        throw conflict('NORM_CATALOG_READ_ONLY',
          'El catálogo de normativas es de solo lectura. Se actualiza en el archivo versionado del backend y mediante despliegue.');
      },
    });
  }
}
