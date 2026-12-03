import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import { randomUUID } from 'node:crypto';
import { SESSION_COOKIE, type Config } from './config.js';
import { Db } from './db.js';
import { AppError, forbidden } from './errors.js';
import { hmac } from './lib/crypto.js';
import { createLimiters, type Limiters } from './lib/rateLimit.js';
import { createMailer, type Mailer } from './lib/mailer.js';
import type { AuthState } from './context.js';

import authRoutes from './modules/auth.js';
import meRoutes from './modules/me.js';
import dashboardRoutes from './modules/dashboard.js';
import classRoutes from './modules/classes.js';
import contentRoutes from './modules/contents.js';
import assignmentRoutes from './modules/assignments.js';
import attemptRoutes from './modules/attempts.js';
import progressRoutes from './modules/progress.js';
import badgeRoutes from './modules/badges.js';
import normRoutes from './modules/norms.js';
import activityRoutes from './modules/activities.js';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type BuildOptions = { config: Config; db?: Db; mailer?: Mailer; limiters?: Limiters };

export async function buildApp({ config, db, mailer, limiters }: BuildOptions): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: 1024 * 1024, // 1 MiB
    trustProxy: config.TRUST_PROXY,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // Errores del enrutador (URL mal codificada, parámetros inválidos) con el formato uniforme.
    frameworkErrors: (err, req, reply) => {
      const status = (err as any).statusCode && (err as any).statusCode < 500 ? (err as any).statusCode : 400;
      (reply as any).status(status).send({ code: 'BAD_REQUEST', message: 'Solicitud mal formada.', requestId: req.id, details: [] });
    },
    logger: {
      level: config.LOG_LEVEL,
      // Nivel como texto ("error", "warn"…) para que Railway clasifique la severidad.
      formatters: { level: (label) => ({ level: label }) },
      // Nunca registrar cookies, tokens ni cuerpos (respuestas de alumnos, contraseñas).
      redact: ['req.headers.cookie', 'req.headers["x-csrf-token"]', 'req.headers.authorization', 'res.headers["set-cookie"]'],
      serializers: {
        req: (r) => ({ id: r.id, method: r.method, url: r.url.split('?')[0] }),
      },
    },
  });

  const database =
    db ?? new Db({ connectionString: config.DATABASE_URL, ssl: config.DATABASE_SSL, max: config.DATABASE_POOL_MAX });
  app.decorate('ctx', {
    config,
    db: database,
    mailer: mailer ?? createMailer({ smtpUrl: config.SMTP_URL, from: config.MAIL_FROM, env: config.NODE_ENV }, app.log),
    limiters: limiters ?? createLimiters(),
  });
  app.decorateRequest('auth', null);

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });

  // Respuestas JSON nunca se almacenan en caché compartida.
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Request-Id', req.id);
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.addHook('onRequest', async (req) => {
    // Validación de Origin en toda mutación (incluido login sin CSRF previo). CORS cerrado: no se emiten cabeceras CORS.
    if (UNSAFE.has(req.method)) {
      const origin = req.headers.origin;
      if (origin !== config.APP_ORIGIN) throw forbidden('Origen no permitido.', 'ORIGIN_REJECTED');
    }

    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      const row = await app.ctx.db.one(
        `SELECT s.id AS session_id, s.csrf_hash, s.expires_at,
                u.id, u.name, u.email, u.role, u.status
           FROM session s JOIN app_user u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
        [hmac(config.TOKEN_SECRET, 'session', token)],
      );
      if (row && row.status === 'active') {
        req.auth = {
          user: { id: row.id, name: row.name, email: row.email, role: row.role, status: row.status },
          sessionId: row.session_id,
          sessionToken: token,
          csrfHash: row.csrf_hash,
          expiresAt: row.expires_at,
        } satisfies AuthState;
      }
    }

    // Límite general: 120/min por sesión u origen.
    app.ctx.limiters.general.consume(req.auth ? `s:${req.auth.sessionId}` : `ip:${req.ip}`);
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
      return reply.status(err.status).send({ code: err.code, message: err.message, requestId: req.id, details: err.details });
    }
    const code = (err as FastifyError).code;
    if (code === 'FST_ERR_CTP_INVALID_JSON_BODY' || code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || (err as any).statusCode === 400) {
      return reply.status(400).send({ code: 'BAD_REQUEST', message: 'El cuerpo de la solicitud no es JSON válido.', requestId: req.id, details: [] });
    }
    if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send({ code: 'PAYLOAD_TOO_LARGE', message: 'El cuerpo excede 1 MiB.', requestId: req.id, details: [] });
    }
    if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply.status(415).send({ code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Use application/json.', requestId: req.id, details: [] });
    }
    // Datos que PostgreSQL rechaza (longitud, rango numérico, codificación): error del cliente, no del servidor.
    const pgCode = (err as any).code as string | undefined;
    if (pgCode && ['22001', '22003', '22021', '22P05', '22007', '22008'].includes(pgCode)) {
      req.log.warn({ pgCode }, 'dato rechazado por PostgreSQL');
      return reply.status(422).send({ code: 'VALIDATION_ERROR', message: 'Un valor no es válido o excede el tamaño permitido.', requestId: req.id, details: [] });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ code: 'INTERNAL', message: 'Error interno.', requestId: req.id, details: [] });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ code: 'NOT_FOUND', message: 'Recurso no encontrado.', requestId: req.id, details: [] }),
  );

  // Rechazar el arranque si la base no es UTF-8 (en Windows initdb suele usar WIN1252 y fallarían emojis y acentos raros).
  app.addHook('onReady', async () => {
    const r = await app.ctx.db.one(`SELECT current_setting('server_encoding') AS enc`);
    if (r?.enc !== 'UTF8') {
      throw new Error(`La base de datos debe usar codificación UTF8 (actual: ${r?.enc}). Créela con ENCODING 'UTF8'.`);
    }
  });

  app.get('/health', async () => {
    await app.ctx.db.query('SELECT 1');
    return { status: 'ok' };
  });

  await app.register(
    async (api) => {
      await api.register(authRoutes);
      await api.register(meRoutes);
      await api.register(dashboardRoutes);
      await api.register(classRoutes);
      await api.register(contentRoutes);
      await api.register(assignmentRoutes);
      await api.register(attemptRoutes);
      await api.register(progressRoutes);
      await api.register(badgeRoutes);
      await api.register(normRoutes);
      await api.register(activityRoutes);
    },
    { prefix: '/api/v1' },
  );

  // Mantenimiento periódico: idempotencia caducada y ventanas de rate limit.
  const timer = setInterval(() => {
    app.ctx.limiters.login.sweep();
    app.ctx.limiters.email.sweep();
    app.ctx.limiters.general.sweep();
    app.ctx.db.query('DELETE FROM idempotency_record WHERE expires_at < now()').catch((err) => app.log.warn({ err }, 'cleanup failed'));
  }, 10 * 60 * 1000);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    if (!db) await database.close();
  });

  return app;
}
