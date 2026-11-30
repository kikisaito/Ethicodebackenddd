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
  // Desarrollo, o producción con MAIL_TRANSPORT=log explícito: el enlace se imprime en el log.
  if (opts.env === 'production') {
    log.warn('MAIL_TRANSPORT=log: los enlaces de verificación y recuperación se escriben en el log. Configure SMTP_URL cuanto antes.');
  }
  return {
    async send(_to, subject, text) {
      log.warn({ subject }, `[dev-mailer] ${text}`);
    },
  };
}
