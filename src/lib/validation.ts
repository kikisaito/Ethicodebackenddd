import { z } from 'zod';
import { unprocessable, type ErrorDetail } from '../errors.js';

/** Valida y convierte; errores de esquema → 422 con el campo faltante o inválido (RF-12). */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const bad = findInvalidText(data);
  if (bad !== null) {
    throw unprocessable('El texto contiene caracteres no permitidos.', [
      { field: bad || undefined, issue: 'Carácter nulo o UTF-16 inválido' },
    ]);
  }
  const r = schema.safeParse(data ?? {});
  if (r.success) return r.data;
  const details: ErrorDetail[] = r.error.issues.map((i) => ({
    field: i.path.length ? i.path.join('.') : undefined,
    issue: describeIssue(i),
  }));
  const first = details[0];
  const message = first?.field
    ? `Campo inválido o faltante: ${first.field}.`
    : first?.issue ?? 'La solicitud contiene datos inválidos.';
  throw unprocessable(message, details);
}

function describeIssue(i: z.core.$ZodIssue): string {
  if (i.code === 'unrecognized_keys') return `Campos no permitidos: ${(i as any).keys.join(', ')}`;
  if (i.code === 'invalid_type' && (i as any).input === undefined) return 'Campo obligatorio';
  return i.message;
}

// PostgreSQL no admite U+0000 en text/jsonb, y un surrogate suelto no es UTF-8 válido.
const INVALID_TEXT = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Devuelve la ruta del primer texto inválido (también en claves), o null si todo es válido. */
function findInvalidText(value: unknown, path = '', depth = 0): string | null {
  if (typeof value === 'string') return INVALID_TEXT.test(value) ? path : null;
  if (value === null || typeof value !== 'object' || depth > 64) return null;
  for (const [k, v] of Object.entries(value)) {
    const p = path ? `${path}.${k}` : k;
    if (INVALID_TEXT.test(k)) return p;
    const r = findInvalidText(v, p, depth + 1);
    if (r !== null) return r;
  }
  return null;
}

/** PATCH vacío → 422. */
export function requireNonEmpty(obj: Record<string, unknown>) {
  if (Object.values(obj).every((v) => v === undefined)) {
    throw unprocessable('La solicitud de actualización no contiene cambios.', [{ issue: 'PATCH vacío' }]);
  }
}

// ---------------------------------------------------------------- primitivas compartidas
export const uuid = z.uuid();
export const isoDate = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
export const nonEmpty = (max: number) => z.string().trim().min(1).max(max);
export const httpsUrl = z
  .url({ protocol: /^https$/ })
  .max(2000);
export const password = z.string().min(12, 'Mínimo 12 caracteres').max(128, 'Máximo 128 caracteres');
export const email = z
  .email()
  .max(254)
  .transform((s) => s.trim().toLowerCase());

export const pagination = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};

export const idParams = <K extends string>(...keys: K[]) =>
  z.strictObject(Object.fromEntries(keys.map((k) => [k, uuid])) as Record<K, typeof uuid>);
