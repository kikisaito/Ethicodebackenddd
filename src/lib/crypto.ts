import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Token opaco de 256 bits en base64url. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Código de invitación legible (Crockford base32, sin caracteres ambiguos), 10 caracteres ≈ 50 bits. */
export function inviteCode(length = 10): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const buf = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[buf[i]! & 31];
  return out;
}

export function normalizeInviteCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

/**
 * HMAC con secreto del servidor: una fuga de la BD no permite validar tokens ni
 * hacer fuerza bruta fuera de línea sobre códigos cortos.
 */
export function hmac(secret: string, purpose: string, value: string): string {
  return createHmac('sha256', secret).update(`${purpose}:${value}`).digest('base64url');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** JSON canónico (claves ordenadas) para comparar solicitudes idempotentes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}
