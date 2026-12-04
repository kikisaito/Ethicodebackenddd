# ETHI-CODE · Backend

API REST de ETHI-CODE que implementa el **Contrato API v1.0.0** (67 operaciones bajo `/api/v1`) sobre el **modelo de BD v2.0** (24 tablas, PostgreSQL 16+).

**¿Vas a construir el frontend?** Lee [docs/GUIA_FRONTEND.md](docs/GUIA_FRONTEND.md): configuración de mismo origen, sesión y CSRF, todos los endpoints con ejemplos, códigos de error, tipos TypeScript y el mapa de pantallas.

**Stack:** Node.js 22+, TypeScript, Fastify 5, `pg` (consultas parametrizadas), Zod (validación estricta), Argon2id, PDFKit.

## Arranque local

```powershell
npm install
docker compose up -d          # PostgreSQL 16 en el puerto 5434 (o usa tu instalación local)
copy .env.example .env        # completa DATABASE_URL y TOKEN_SECRET
npm run migrate               # crea el esquema aislado `ethicode`
$env:ADMIN_EMAIL="tu@correo"; $env:ADMIN_NAME="Admin"; $env:ADMIN_PASSWORD="una-contraseña-larga"; npm run create-admin
npm run dev
```

Con docker compose: `DATABASE_URL=postgres://ethicode_dev:ethicode_dev@localhost:5434/ethicode`.
En desarrollo, sin `SMTP_URL`, los enlaces de verificación y recuperación se imprimen en el log.

## Pruebas

```powershell
npm test
```

Usan un PostgreSQL embebido (PGlite), así que no necesitan servidor. Para probar contra un PostgreSQL real, migra una base vacía y define `TEST_DATABASE_URL`.

### Pruebas de estrés

```powershell
npm run test:stress
```

Levantan un **PostgreSQL 16 real** embebido (paquete `embedded-postgres`, UTF-8) con un pool de 20 conexiones, de modo que bloqueos e índices únicos compiten de verdad:

- `test/stress/concurrency.test.ts`: carreras (25 solicitudes simultáneas) en inicio de intentos, `maxAttempts`, `revision`, `Idempotency-Key`, calificación doble, unión a clase, títulos, secuencia de versiones, posiciones, insignias, tokens de verificación, registro duplicado, último admin y documento legal vigente.
- `test/stress/fuzz.test.ts`: cuerpos basura, `__proto__`, inyección SQL, bytes nulos, surrogates, textos de 200 KB, IDs y consultas inválidas en **las 67 operaciones** y con cuatro identidades; matriz de permisos (anónimo, estudiante, profesor, profesor ajeno), CSRF/Origin, 413/415/404, límite de 120/min y ausencia de secretos en respuestas.
- `test/stress/scenarios.test.ts`: suspensión o caducidad a mitad de sesión, plazo que vence con intento abierto, `after_close`, archivado de contenido/módulo/clase, re-inscripción, idempotencia mal usada y enumeración de cuentas.
- `test/stress/load.test.ts`: N alumnos simultáneos (`LOAD_STUDENTS`, 60 por defecto) haciendo el recorrido completo, 2000 lecturas públicas y ráfaga de logins. Escribe `reports/load-report.json`.

Resultado de referencia (equipo de desarrollo, 250 alumnos simultáneos, 5060 solicitudes, 0 errores): p95 entre 138 ms y 369 ms en todas las operaciones salvo el PDF (573 ms); `/norms` p95 42 ms. La meta del contrato (media < 2 s) se cumple con holgura, pero no sustituye una medición en el entorno de despliegue.

**Requisito de despliegue:** la base debe crearse en **UTF-8**. En Windows, `initdb` suele usar WIN1252 y rechazaría emojis y otros caracteres; la API se niega a arrancar si la codificación no es UTF8.

## Estructura

```
db/migrations/001_schema.sql   esquema completo (24 tablas, CHECK, FKs compuestas, índices parciales)
src/app.ts                     servidor: Origin, sesión, rate limit, errores uniformes
src/context.ts                 autenticación, CSRF, cookie, auditoría
src/lib/                       acceso por recurso, validación de contenido, calificación, progreso, idempotencia
src/modules/                   rutas por área (auth, me, classes, contents, assignments, attempts, progress, badges, norms, admin, dashboard)
scripts/                       migrate y create-admin
test/                          pruebas de extremo a extremo
```

## Decisiones de implementación

- **Biblioteca normativa:** `src/catalog/norms.ts` contiene las fichas públicas versionadas. No requiere carga administrativa ni seed. Actualización, fuentes verificadas y compatibilidad: [docs/NORMATIVAS.md](docs/NORMATIVAS.md). Pruebas independientes: `npm run test:norms`.

- **Sesión:** cookie `__Host-ethicode_session` (Secure, HttpOnly, SameSite=Lax, 8 h). El token se guarda como HMAC; el token CSRF se deriva de la sesión y se obtiene en `GET /auth/session`. Toda mutación exige `Origin` exacto y las autenticadas también `X-CSRF-Token`. No se emiten cabeceras CORS.
- **Hashes:** sesión, CSRF, verificación, recuperación e invitaciones usan HMAC-SHA256 con `TOKEN_SECRET`, así que una copia de la BD no permite validar tokens ni forzar códigos cortos.
- **Alcance:** cada ruta resuelve clase → inscripción → autor/titular; todo recurso fuera de alcance responde 404. Los accesos de admin a clases o contenido ajeno se auditan.
- **Concurrencia:** iniciar intento bloquea la inscripción (`FOR UPDATE`) y la actividad (`FOR SHARE`); los índices únicos parciales cubren las carreras. Guardar, enviar y calificar comparan `revision`. `Idempotency-Key` (opcional, UUID) en iniciar y enviar intento.
- **Rate limit:** en memoria (una instancia). Con varias réplicas hay que moverlo a un almacén compartido.
- **Registro:** `acceptedDocumentIds` debe coincidir con los documentos legales vigentes. `ageDeclaration: true` es obligatorio (casilla del aviso, sección 12).
- **RF-13:** el título normalizado es único por autor entre contenidos no archivados de **cualquier** tipo.
- **Fuentes:** el contenido lleva `sources: [{label, url}]` (https, mínimo 1). Cada clave de respuesta cita su `source`.

## Despliegue

### Railway (producción actual)

Servicio `api` en el proyecto `ethicode`, conectado a `main` (cada push despliega). Configuración del servicio (Railway ya no lee `railway.json` en servicios nuevos; se define en el panel):

| Ajuste | Valor |
|---|---|
| Build | `npm run build` |
| Pre-deploy | `npm run migrate:prod` (aplica migraciones antes de cada despliegue) |
| Start | `npm start` |
| Healthcheck | `/health` |
| Variables | `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `NODE_ENV=production`, `PORT=3000`, `TRUST_PROXY=true`, `COOKIE_SECURE=true`, `APP_ORIGIN=<origen del frontend>`, `TOKEN_SECRET` (generado por Railway), `MAIL_TRANSPORT=log` hasta configurar `SMTP_URL`, `REQUIRE_EMAIL_VERIFICATION=false` (las cuentas entran al registrarse; poner `true` cuando haya SMTP) |

Primer administrador: en la terminal del servicio, `ADMIN_EMAIL=… ADMIN_NAME=… ADMIN_PASSWORD=… npm run create-admin:prod`.


- Separar la cuenta de migración (DDL) de la cuenta de aplicación: `GRANT USAGE ON SCHEMA ethicode` y `SELECT, INSERT, UPDATE, DELETE` sobre sus tablas, sin DDL.
- HTTPS obligatorio, `DATABASE_SSL=true`, `COOKIE_SECURE=true`, `SMTP_URL` configurado, `TRUST_PROXY=true` detrás de un proxy.
- `npm run build && npm start`.
