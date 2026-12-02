import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().min(1),
  DATABASE_SSL: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  /** Origen público exacto del frontend (mismo origen que la API), p. ej. https://ethicode.mx */
  APP_ORIGIN: z.string().url(),
  /** Secreto para HMAC de tokens de sesión, CSRF, verificación, recuperación e invitaciones. */
  TOKEN_SECRET: z.string().min(32, 'TOKEN_SECRET debe tener al menos 32 caracteres'),
  COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  TRUST_PROXY: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** false: las cuentas quedan verificadas al registrarse y pueden iniciar sesión de inmediato (sin enlace por correo). */
  REQUIRE_EMAIL_VERIFICATION: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  SMTP_URL: z.string().optional(),
  /** 'log' imprime los enlaces de correo en el log en lugar de enviarlos. Solo como medida temporal en producción. */
  MAIL_TRANSPORT: z.enum(['smtp', 'log']).optional(),
  MAIL_FROM: z.string().default('ETHI-CODE <no-reply@ethicode.local>'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Configuración inválida: ${msg}`);
  }
  if (parsed.data.NODE_ENV === 'production' && !parsed.data.SMTP_URL && parsed.data.MAIL_TRANSPORT !== 'log') {
    throw new Error('Configuración inválida: SMTP_URL es obligatorio en producción (o MAIL_TRANSPORT=log de forma temporal)');
  }
  if (parsed.data.NODE_ENV === 'production' && !parsed.data.COOKIE_SECURE) {
    throw new Error('Configuración inválida: COOKIE_SECURE debe ser true en producción');
  }
  return parsed.data;
}

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = '__Host-ethicode_session';
export const APP_TIMEZONE = 'America/Mexico_City';
