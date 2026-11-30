/**
 * Crea (o promueve) la primera cuenta de administrador. Los administradores
 * no se crean por registro público; este script es el arranque inicial.
 *   ADMIN_EMAIL=... ADMIN_NAME="..." ADMIN_PASSWORD=... npm run create-admin
 */
import pg from 'pg';
import { hashPassword } from '../src/lib/password.js';

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const name = process.env.ADMIN_NAME?.trim();
const password = process.env.ADMIN_PASSWORD;
const url = process.env.DATABASE_URL;
if (!email || !name || !password || !url) {
  throw new Error('Defina ADMIN_EMAIL, ADMIN_NAME, ADMIN_PASSWORD y DATABASE_URL');
}
if (password.length < 12 || password.length > 128) throw new Error('La contraseña debe tener de 12 a 128 caracteres');

const client = new pg.Client({ connectionString: url, options: '-c search_path=ethicode' });
await client.connect();
try {
  const hash = await hashPassword(password);
  const r = await client.query(
    `INSERT INTO app_user (name, email, role, password_hash, email_verified_at) VALUES ($1,$2,'admin',$3, now())
     ON CONFLICT (email) DO UPDATE SET role = 'admin', status = 'active', closed_at = NULL
     RETURNING id`,
    [name, email, hash],
  );
  await client.query(`INSERT INTO user_preference (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [r.rows[0].id]);
  console.log(`admin listo: ${r.rows[0].id}`);
} finally {
  await client.end();
}
