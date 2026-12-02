import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, setup, type Env } from './helpers.js';

/** REQUIRE_EMAIL_VERIFICATION=false: registrarse y entrar de inmediato, sin enlace por correo. */
let env: Env;
const PW = 'contraseña-segura-123';

beforeAll(async () => {
  env = await setup({ REQUIRE_EMAIL_VERIFICATION: 'false' });
}, 60_000);
afterAll(async () => {
  await env?.close();
});

describe('sin verificación de correo', () => {
  it('registro deja la cuenta verificada, no envía correo y permite login inmediato', async () => {
    const r = await new Client(env.app).post('/auth/register', {
      name: 'Ana', email: 'ana@gmail.com', password: PW, acceptedDocumentIds: [], ageDeclaration: true,
    });
    expect(r.statusCode).toBe(202);
    expect(r.json().message).toBe('Registro recibido. Ya puede iniciar sesión.');
    expect(env.mailer.outbox).toHaveLength(0);
    const c = await new Client(env.app).login('ana@gmail.com', PW);
    expect(c.user.emailVerified).toBe(true);
    expect((await c.get('/me')).statusCode).toBe(200);
  });

  it('el mismo mensaje si el correo ya existe (no revela cuentas)', async () => {
    const r = await new Client(env.app).post('/auth/register', {
      name: 'Otra', email: 'ana@gmail.com', password: PW, acceptedDocumentIds: [], ageDeclaration: true,
    });
    expect(r.statusCode).toBe(202);
    expect(r.json().message).toBe('Registro recibido. Ya puede iniciar sesión.');
  });

  it('cuentas antiguas sin verificar pueden entrar y quedan verificadas', async () => {
    const { hashPassword } = await import('../src/lib/password.js');
    await env.db.query(`INSERT INTO app_user (name, email, password_hash) VALUES ('Vieja', 'vieja@gmail.com', $1)`, [await hashPassword(PW)]);
    const c = await new Client(env.app).login('vieja@gmail.com', PW);
    expect(c.user.emailVerified).toBe(true);
    const row = await env.db.one(`SELECT email_verified_at FROM app_user WHERE email = 'vieja@gmail.com'`);
    expect(row.email_verified_at).not.toBeNull();
  });

  it('una cuenta así se puede inscribir por correo y unirse a clases', async () => {
    const { createUserDirect } = await import('./helpers.js');
    await createUserDirect(env.db, { email: 'profe@gmail.com', name: 'Profe', role: 'teacher', password: PW });
    const t = await new Client(env.app).login('profe@gmail.com', PW);
    const cls = (await t.post('/classes', { name: 'Clase' })).json();
    expect((await t.post(`/classes/${cls.id}/members`, { email: 'ana@gmail.com' })).statusCode).toBe(201);
  });

  it('reenviar verificación responde genérico y no envía nada; las credenciales malas siguen siendo 401', async () => {
    const r = await new Client(env.app).post('/auth/resend-verification', { email: 'ana@gmail.com' });
    expect(r.statusCode).toBe(202);
    expect(env.mailer.outbox).toHaveLength(0);
    const bad = await new Client(env.app).post('/auth/login', { email: 'ana@gmail.com', password: 'incorrecta-1234' });
    expect(bad.statusCode).toBe(401);
  });
});
