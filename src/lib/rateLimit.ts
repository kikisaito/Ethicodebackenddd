import { tooManyRequests } from '../errors.js';

/**
 * Ventana deslizante en memoria. Suficiente para una sola instancia; con varias
 * réplicas sustituir por un almacén compartido (PostgreSQL o Redis) con la misma interfaz.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly limit: number, private readonly windowMs: number) {}

  /** Registra un intento y lanza 429 con Retry-After si se excede el límite. */
  consume(key: string, now = Date.now()): void {
    const from = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > from);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      throw tooManyRequests((list[0]! + this.windowMs - now) / 1000);
    }
    list.push(now);
    this.hits.set(key, list);
  }

  /** Comprueba sin registrar. */
  check(key: string, now = Date.now()): void {
    const from = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > from);
    if (list.length >= this.limit) throw tooManyRequests((list[0]! + this.windowMs - now) / 1000);
  }

  reset(key: string) {
    this.hits.delete(key);
  }

  sweep(now = Date.now()) {
    const from = now - this.windowMs;
    for (const [k, list] of this.hits) {
      const kept = list.filter((t) => t > from);
      if (kept.length) this.hits.set(k, kept);
      else this.hits.delete(k);
    }
  }
}

export function createLimiters(scale = 1) {
  return {
    /** 10 intentos de login por 15 minutos por cuenta y origen. */
    login: new RateLimiter(10 * scale, 15 * 60 * 1000),
    /** 3 correos por hora por destinatario y origen. */
    email: new RateLimiter(3 * scale, 60 * 60 * 1000),
    /** 120 solicitudes por minuto por sesión u origen. */
    general: new RateLimiter(120 * scale, 60 * 1000),
  };
}
export type Limiters = ReturnType<typeof createLimiters>;
