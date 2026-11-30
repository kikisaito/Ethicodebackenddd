import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { SESSION_COOKIE } from './config.js';
import type { Db, DbLike } from './db.js';
import type { Limiters } from './lib/rateLimit.js';
import type { Mailer } from './lib/mailer.js';
import { forbidden, unauthorized } from './errors.js';
import { hmac, safeEqual } from './lib/crypto.js';

export type Role = 'student' | 'teacher' | 'admin';

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: Role;
  status: 'active' | 'suspended' | 'closed';
};

export type AuthState = {
  user: AuthUser;
  sessionId: string;
  sessionToken: string;
  csrfHash: string;
  expiresAt: Date;
};

export type AppContext = {
  config: Config;
  db: Db;
  mailer: Mailer;
  limiters: Limiters;
};

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    auth: AuthState | null;
  }
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function csrfFor(config: Config, sessionToken: string): string {
  return hmac(config.TOKEN_SECRET, 'csrf', sessionToken);
}

/**
 * Exige sesión válida y, en mutaciones, el encabezado X-CSRF-Token.
 * Opcionalmente restringe por rol (403).
 */
export function requireAuth(req: FastifyRequest, roles?: Role[]): AuthUser {
  const auth = req.auth;
  if (!auth) throw unauthorized();
  if (UNSAFE.has(req.method)) {
    const header = req.headers['x-csrf-token'];
    const token = typeof header === 'string' ? header : '';
    const expected = hmac(req.server.ctx.config.TOKEN_SECRET, 'csrf-hash', token);
    if (!token || !safeEqual(expected, auth.csrfHash)) {
      throw forbidden('Token CSRF ausente o inválido.', 'CSRF_INVALID');
    }
  }
  if (roles && !roles.includes(auth.user.role)) throw forbidden();
  return auth.user;
}

export function setSessionCookie(reply: FastifyReply, config: Config, token: string, expiresAt: Date) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.COOKIE_SECURE,
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(reply: FastifyReply, config: Config) {
  reply.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: config.COOKIE_SECURE, sameSite: 'lax', path: '/' });
}

/** Auditoría mínima: nunca respuestas, credenciales ni documentos de identidad. */
export async function audit(
  db: DbLike,
  req: FastifyRequest,
  action: string,
  resourceType: string,
  resourceId: string | null,
) {
  await db.query(
    `INSERT INTO audit_event (actor_id, action, resource_type, resource_id, request_id) VALUES ($1,$2,$3,$4,$5)`,
    [req.auth?.user.id ?? null, action, resourceType, resourceId, req.id],
  );
}
