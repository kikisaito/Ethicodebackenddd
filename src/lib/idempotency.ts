import type { FastifyReply, FastifyRequest } from 'fastify';
import { IDEMPOTENCY_TTL_MS } from '../config.js';
import type { Tx } from '../db.js';
import { isUniqueViolation } from '../db.js';
import { unprocessable } from '../errors.js';
import { canonicalJson, sha256 } from './crypto.js';
import { uuid } from './validation.js';

type Result = { status: number; body: unknown };

class Replay extends Error {}

/**
 * Ejecuta una operación con Idempotency-Key opcional. La comprobación de repetición
 * precede a cualquier validación de revision: una repetición devuelve el resultado original
 * durante 24 horas. Solo se guardan resultados exitosos.
 */
export async function idempotent(
  req: FastifyRequest,
  reply: FastifyReply,
  userId: string,
  fn: (tx: Tx) => Promise<Result>,
) {
  const db = req.server.ctx.db;
  const header = req.headers['idempotency-key'];
  if (header === undefined) {
    const r = await db.tx(fn);
    return reply.status(r.status).send(r.body);
  }
  const key = uuid.safeParse(header);
  if (!key.success) {
    throw unprocessable('Idempotency-Key debe ser un UUID.', [{ field: 'Idempotency-Key', issue: 'Formato inválido' }]);
  }
  const operation = `${req.method} ${req.url.split('?')[0]}`;
  const requestHash = sha256(canonicalJson(req.body ?? null));

  const lookup = async () => {
    const prev = await db.one(
      `SELECT request_hash, response_code, response_body FROM idempotency_record
        WHERE user_id = $1 AND key = $2 AND operation = $3 AND expires_at > now()`,
      [userId, key.data, operation],
    );
    if (!prev) return null;
    if (prev.request_hash !== requestHash) {
      throw unprocessable('La Idempotency-Key ya se usó con otra solicitud.', [], 'IDEMPOTENCY_KEY_REUSED');
    }
    reply.header('Idempotent-Replayed', 'true');
    return reply.status(prev.response_code).send(prev.response_body);
  };

  const replayed = await lookup();
  if (replayed) return replayed;

  try {
    const r = await db.tx(async (tx) => {
      const out = await fn(tx);
      await tx.query(`DELETE FROM idempotency_record WHERE user_id = $1 AND key = $2 AND operation = $3 AND expires_at <= now()`, [
        userId,
        key.data,
        operation,
      ]);
      try {
        await tx.savepoint(() =>
          tx.query(
            `INSERT INTO idempotency_record (user_id, key, operation, request_hash, response_code, response_body, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [userId, key.data, operation, requestHash, out.status, JSON.stringify(out.body), new Date(Date.now() + IDEMPOTENCY_TTL_MS)],
          ),
        );
      } catch (err) {
        // Otra solicitud concurrente con la misma clave ganó: descartar este trabajo.
        if (isUniqueViolation(err)) throw new Replay();
        throw err;
      }
      return out;
    });
    return reply.status(r.status).send(r.body);
  } catch (err) {
    if (err instanceof Replay) {
      const again = await lookup();
      if (again) return again;
    }
    throw err;
  }
}
