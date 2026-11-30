import nodemailer from 'nodemailer';
import type { FastifyBaseLogger } from 'fastify';

export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

/** Mailer de captura para pruebas: guarda los mensajes en memoria. */
export class MemoryMailer implements Mailer {
  readonly outbox: { to: string; subject: string; text: string }[] = [];
  async send(to: string, subject: string, text: string) {
    this.outbox.push({ to, subject, text });
  }
}

export function createMailer(opts: { smtpUrl?: string; from: string; env: string }, log: FastifyBaseLogger): Mailer {
  if (opts.smtpUrl) {
    const transport = nodemailer.createTransport(opts.smtpUrl);
    return {
      async send(to, subject, text) {
        await transport.sendMail({ from: opts.from, to, subject, text });
      },
    };
  }
  // Solo desarrollo: se imprime el enlace en consola (en producción SMTP_URL es obligatorio).
  return {
    async send(_to, subject, text) {
      log.warn({ subject }, `[dev-mailer] ${text}`);
    },
  };
}
