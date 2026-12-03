import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  RESET_TOKEN_TTL_MS,
  SESSION_TTL_MS,
  VERIFY_TOKEN_TTL_MS,
} from '../config.js';
import {
  audit,
  clearSessionCookie,
  csrfFor,
  requireAuth,
  setSessionCookie,
  type AppContext,
} from '../context.js';
import type { DbLike } from '../db.js';
import { isUniqueViolation } from '../db.js';
import { conflict, forbidden, unauthorized, unprocessable } from '../errors.js';
import { hmac, randomToken } from '../lib/crypto.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../lib/password.js';
import { email, nonEmpty, parse, password, uuid } from '../lib/validation.js';
import { emailDomain } from '../lib/util.js';
import { serializeUser } from './serializers.js';

const RegisterSchema = z.strictObject({
  name: nonEmpty(200),
  email,
  password,
  /** Alumno o Maestro, elegido al registrarse. 'admin' nunca se acepta por esta v��a. */
  role: z.enum(['student', 'teacher'], { message: 'El tipo de cuenta debe ser student o teacher' }).default('student'),
  studentNumber: z.string().trim().regex(/^[0-9]{6,20}$/, 'La matrícula debe tener de 6 a 20 dígitos').optional(),
  /** IDs de los documentos legales vigentes que el usuario aceptó marcando la casilla (sin premarcado). */
  acceptedDocumentIds: z.array(uuid).max(10),
  /** Declaración obligatoria del aviso (sección 12): mayor de edad o con autorización de tutor. */
  ageDeclaration: z.literal(true, { message: 'Debe confirmar la declaración de edad' }),
  preferences: z
    .strictObject({ notifications: z.boolean().default(false), anonymousStatistics: z.boolean().default(false) })
    .default({ notifications: false, anonymousStatistics: false }),
});
const LoginSchema = z.strictObject({ email, password: z.string().min(1).max(128) });
const EmailInput = z.strictObject({ email });
const TokenInput = z.strictObject({ token: z.string().min(16).max(200) });
const ResetPassword = z.strictObject({ token: z.string().min(16).max(200), newPassword: password });

const GENERIC_REGISTER = { message: 'Si los datos son válidos, recibirá un correo para verificar su cuenta.' };
// Sin verificación de correo: el mismo mensaje sirve exista o no la cuenta (no revela cuentas).
const GENERIC_REGISTER_NO_VERIFY = { message: 'Registro recibido. Ya puede iniciar sesión.' };
const GENERIC_EMAIL = { message: 'Si la cuenta existe, recibirá un correo con instrucciones.' };

export async function issueAuthToken(
  ctx: AppContext,
  db: DbLike,
  userId: string,
  kind: 'verify_email' | 'reset_password',
): Promise<string> {
  // Invalida tokens previos del mismo tipo.
  await db.query(`UPDATE auth_token SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`, [userId, kind]);
  const token = randomToken();
  const ttl = kind === 'verify_email' ? VERIFY_TOKEN_TTL_MS : RESET_TOKEN_TTL_MS;
  await db.query(
    `INSERT INTO auth_token (user_id, kind, token_hash, expires_at) VALUES ($1,$2,$3,$4)`,
    [userId, kind, hmac(ctx.config.TOKEN_SECRET, kind, token), new Date(Date.now() + ttl)],
  );
  return token;
}

/** Consumo atómico: un solo UPDATE condicional; dos solicitudes simultáneas no pueden usarlo dos veces. */
async function consumeAuthToken(ctx: AppContext, db: DbLike, kind: string, token: string): Promise<string | null> {
  const row = await db.one<{ user_id: string }>(
    `UPDATE auth_token SET used_at = now()
      WHERE token_hash = $1 AND kind = $2 AND used_at IS NULL AND expires_at > now()
      RETURNING user_id`,
    [hmac(ctx.config.TOKEN_SECRET, kind, token), kind],
  );
  return row?.user_id ?? null;
}

export async function createSession(ctx: AppContext, db: DbLike, userId: string) {
  const token = randomToken();
  const csrfToken = csrfFor(ctx.config, token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.query(
    `INSERT INTO session (user_id, token_hash, csrf_hash, expires_at) VALUES ($1,$2,$3,$4)`,
    [userId, hmac(ctx.config.TOKEN_SECRET, 'session', token), hmac(ctx.config.TOKEN_SECRET, 'csrf-hash', csrfToken), expiresAt],
  );
  return { token, csrfToken, expiresAt };
}

export async function revokeAllSessions(db: DbLike, userId: string) {
  await db.query(`UPDATE session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
}

function link(ctx: AppContext, path: string, token: string) {
  return `${ctx.config.APP_ORIGIN}${path}#token=${encodeURIComponent(token)}`;
}

function emailLimit(ctx: AppContext, req: FastifyRequest, recipient: string): boolean {
  try {
    ctx.limiters.email.consume(`${recipient}|${req.ip}`);
    return true;
  } catch {
    // Respuesta genérica: no revelar existencia; simplemente no se envía otro correo.
    return false;
  }
}

export default async function authRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.post('/auth/register', async (req, reply) => {
    const input = parse(RegisterSchema, req.body);
    const domain = emailDomain(input.email);
    if (input.role === 'teacher' && input.studentNumber) {
      throw unprocessable('La matrícula solo aplica a cuentas de alumno.', [{ field: 'studentNumber', issue: 'No aplica a maestros' }]);
    }

    const current = await ctx.db.query<{ id: string }>(`SELECT id FROM legal_document WHERE is_current`);
    const accepted = new Set(input.acceptedDocumentIds);
    const missing = current.filter((d) => !accepted.has(d.id));
    const unknown = [...accepted].filter((id) => !current.some((d) => d.id === id));
    if (missing.length || unknown.length) {
      throw unprocessable('Debe aceptar las versiones vigentes del aviso de privacidad y los términos.', [
        { field: 'acceptedDocumentIds', issue: 'No coincide con los documentos vigentes' },
      ]);
    }

    let institution: string | null = null;
    if (input.studentNumber) {
      const d = await ctx.db.one(`SELECT domain FROM institution_domain WHERE domain = $1 AND active`, [domain]);
      if (!d) {
        throw unprocessable('La matrícula solo se admite con un correo del dominio institucional reconocido.', [
          { field: 'studentNumber', issue: 'Dominio de correo no institucional' },
        ]);
      }
      institution = domain;
    }

    const passwordHash = await hashPassword(input.password);
    const result = await ctx.db.tx(async (tx) => {
      const existing = await tx.one(`SELECT id FROM app_user WHERE email = $1`, [input.email]);
      if (existing) return null; // respuesta genérica
      let user;
      try {
        user = await tx.savepoint(() =>
          tx.one<{ id: string }>(
            `INSERT INTO app_user (name, email, institution_domain, student_number, role, password_hash, email_verified_at)
             VALUES ($1,$2,$3,$4,$7,$5, CASE WHEN $6::boolean THEN NULL ELSE now() END) RETURNING id`,
            [input.name, input.email, institution, input.studentNumber ?? null, passwordHash, ctx.config.REQUIRE_EMAIL_VERIFICATION, input.role],
          ),
        );
      } catch (err) {
        if (isUniqueViolation(err, 'app_user_email_key')) return null;
        if (isUniqueViolation(err)) throw conflict('STUDENT_NUMBER_TAKEN', 'La matrícula ya está registrada en este dominio.');
        throw err;
      }
      const userId = user!.id;
      await tx.query(`INSERT INTO user_preference (user_id, notifications, anonymous_statistics) VALUES ($1,$2,$3)`, [
        userId,
        input.preferences.notifications,
        input.preferences.anonymousStatistics,
      ]);
      for (const d of current) {
        await tx.query(`INSERT INTO consent (user_id, document_id) VALUES ($1,$2)`, [userId, d.id]);
      }
      if (!ctx.config.REQUIRE_EMAIL_VERIFICATION) return { token: null };
      const token = await issueAuthToken(ctx, tx, userId, 'verify_email');
      return { token };
    });

    if (!ctx.config.REQUIRE_EMAIL_VERIFICATION) return reply.status(202).send(GENERIC_REGISTER_NO_VERIFY);
    if (result?.token && emailLimit(ctx, req, input.email)) {
      await ctx.mailer.send(
        input.email,
        'Verifica tu cuenta de ETHI-CODE',
        `Confirma tu correo en las próximas 24 horas: ${link(ctx, '/verificar-correo', result.token)}`,
      );
    }
    return reply.status(202).send(GENERIC_REGISTER);
  });

  app.post('/auth/verify-email', async (req) => {
    const { token } = parse(TokenInput, req.body);
    const ok = await ctx.db.tx(async (tx) => {
      const userId = await consumeAuthToken(ctx, tx, 'verify_email', token);
      if (!userId) return false;
      // Solo verifica el correo: nunca concede rol por dominio.
      await tx.query(`UPDATE app_user SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [userId]);
      return true;
    });
    if (!ok) throw unprocessable('El enlace de verificación es inválido o ha vencido.', [{ field: 'token', issue: 'Inválido o vencido' }], 'TOKEN_INVALID');
    return { message: 'Correo verificado. Ya puede iniciar sesión.' };
  });

  app.post('/auth/resend-verification', async (req, reply) => {
    const input = parse(EmailInput, req.body);
    if (!ctx.config.REQUIRE_EMAIL_VERIFICATION) return reply.status(202).send(GENERIC_EMAIL);
    const user = await ctx.db.one(`SELECT id FROM app_user WHERE email = $1 AND email_verified_at IS NULL AND status = 'active'`, [input.email]);
    if (user && emailLimit(ctx, req, input.email)) {
      const token = await ctx.db.tx((tx) => issueAuthToken(ctx, tx, user.id, 'verify_email'));
      await ctx.mailer.send(input.email, 'Verifica tu cuenta de ETHI-CODE', `Confirma tu correo: ${link(ctx, '/verificar-correo', token)}`);
    }
    return reply.status(202).send(GENERIC_EMAIL);
  });

  app.post('/auth/login', async (req, reply) => {
    const input = parse(LoginSchema, req.body);
    ctx.limiters.login.consume(`${input.email}|${req.ip}`);

    const user = await ctx.db.one(
      `SELECT id, name, email, role, status, password_hash, email_verified_at, student_number, institution_domain, created_at
         FROM app_user WHERE email = $1`,
      [input.email],
    );
    if (!user) {
      await burnPasswordCheck(input.password);
      throw unauthorized('Correo o contraseña incorrectos.');
    }
    if (!(await verifyPassword(user.password_hash, input.password))) throw unauthorized('Correo o contraseña incorrectos.');
    if (user.status !== 'active') throw forbidden('La cuenta no está activa.', 'ACCOUNT_INACTIVE');
    if (!user.email_verified_at) {
      if (ctx.config.REQUIRE_EMAIL_VERIFICATION) {
        throw forbidden('Debe verificar su correo antes de iniciar sesión.', 'EMAIL_NOT_VERIFIED');
      }
      // Verificación desactivada: las cuentas creadas antes quedan verificadas al entrar,
      // para que el resto de reglas (inscripción, recuperación) las traten igual.
      user.email_verified_at = (await ctx.db.one(
        `UPDATE app_user SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 RETURNING email_verified_at`,
        [user.id],
      ))!.email_verified_at;
    }

    ctx.limiters.login.reset(`${input.email}|${req.ip}`);
    const s = await createSession(ctx, ctx.db, user.id);
    setSessionCookie(reply, ctx.config, s.token, s.expiresAt);
    return { user: serializeUser(user), csrfToken: s.csrfToken, expiresAt: s.expiresAt.toISOString() };
  });

  app.get('/auth/session', async (req) => {
    const u = requireAuth(req);
    const user = await ctx.db.one(
      `SELECT id, name, email, role, status, email_verified_at, student_number, institution_domain, created_at FROM app_user WHERE id = $1`,
      [u.id],
    );
    return {
      user: serializeUser(user),
      csrfToken: csrfFor(ctx.config, req.auth!.sessionToken),
      expiresAt: req.auth!.expiresAt.toISOString(),
    };
  });

  app.post('/auth/logout', async (req, reply) => {
    requireAuth(req);
    await ctx.db.query(`UPDATE session SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [req.auth!.sessionId]);
    clearSessionCookie(reply, ctx.config);
    return reply.status(204).send();
  });

  app.post('/auth/forgot-password', async (req, reply) => {
    const input = parse(EmailInput, req.body);
    const user = await ctx.db.one(
      `SELECT id FROM app_user WHERE email = $1 AND status = 'active' AND email_verified_at IS NOT NULL`,
      [input.email],
    );
    if (user && emailLimit(ctx, req, input.email)) {
      const token = await ctx.db.tx((tx) => issueAuthToken(ctx, tx, user.id, 'reset_password'));
      await ctx.mailer.send(
        input.email,
        'Restablece tu contraseña de ETHI-CODE',
        `Este enlace es válido durante 15 minutos y un solo uso: ${link(ctx, '/restablecer', token)}`,
      );
    }
    return reply.status(202).send(GENERIC_EMAIL);
  });

  app.post('/auth/reset-password', async (req) => {
    const input = parse(ResetPassword, req.body);
    const passwordHash = await hashPassword(input.newPassword);
    const ok = await ctx.db.tx(async (tx) => {
      const userId = await consumeAuthToken(ctx, tx, 'reset_password', input.token);
      if (!userId) return false;
      await tx.query(`UPDATE app_user SET password_hash = $2 WHERE id = $1`, [userId, passwordHash]);
      await revokeAllSessions(tx, userId);
      await tx.query(`UPDATE auth_token SET used_at = now() WHERE user_id = $1 AND kind = 'reset_password' AND used_at IS NULL`, [userId]);
      req.auth = null;
      await audit(tx, req, 'password_reset', 'app_user', userId);
      return true;
    });
    if (!ok) throw unprocessable('El enlace de recuperación es inválido o ha vencido.', [{ field: 'token', issue: 'Inválido o vencido' }], 'TOKEN_INVALID');
    return { message: 'Contraseña actualizada. Inicie sesión de nuevo.' };
  });
}
