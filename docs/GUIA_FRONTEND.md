# Guía para construir el frontend de ETHI-CODE

Esta guía explica **exactamente** cómo consumir el backend de ETHI-CODE (API REST v1). Está escrita para alguien que no ha visto el código del servidor y necesita construir la interfaz completa: autenticación, clases, contenido, evaluaciones, progreso, insignias, normativas, privacidad y administración.

> Fuente de verdad: el código en `src/modules/*.ts`. Si algo de esta guía no coincide con el comportamiento real, manda el código. Las pruebas en `test/api.test.ts` muestran flujos completos de ejemplo.

---

## Índice

1. [Conceptos clave en 2 minutos](#1-conceptos-clave-en-2-minutos)
2. [Levantar el backend en tu máquina](#2-levantar-el-backend-en-tu-máquina)
3. [Configurar el frontend (mismo origen, proxy, cookies)](#3-configurar-el-frontend-mismo-origen-proxy-cookies)
4. [Cliente HTTP de referencia (copiar y pegar)](#4-cliente-http-de-referencia-copiar-y-pegar)
5. [Convenciones de la API](#5-convenciones-de-la-api)
6. [Errores: formato y catálogo de códigos](#6-errores-formato-y-catálogo-de-códigos)
7. [Autenticación y sesión](#7-autenticación-y-sesión)
8. [Cuenta, preferencias, documentos legales y privacidad](#8-cuenta-preferencias-documentos-legales-y-privacidad)
9. [Inicio (dashboard)](#9-inicio-dashboard)
10. [Clases, miembros y módulos](#10-clases-miembros-y-módulos)
11. [Contenido (biblioteca del profesor)](#11-contenido-biblioteca-del-profesor)
12. [Actividades (asignaciones)](#12-actividades-asignaciones)
13. [Intentos, respuestas y calificación](#13-intentos-respuestas-y-calificación)
14. [Progreso (roadmap) y reporte PDF](#14-progreso-roadmap-y-reporte-pdf)
15. [Insignias](#15-insignias)
16. [Matriz normativa (pública)](#16-matriz-normativa-pública)
17. [Administración](#17-administración)
18. [Tipos TypeScript](#18-tipos-typescript)
19. [Mapa de pantallas → endpoints](#19-mapa-de-pantallas--endpoints)
20. [Lista de verificación antes de entregar](#20-lista-de-verificación-antes-de-entregar)

---

## 1. Conceptos clave en 2 minutos

- **Base URL:** `/api/v1`. Todo es JSON (`application/json`), salvo el PDF de progreso.
- **Mismo origen obligatorio.** El frontend y la API deben servirse desde el **mismo origen** (mismo esquema, host y puerto). En desarrollo se logra con un **proxy** (Vite, Next, etc.). No hay CORS: la API rechaza peticiones de otros orígenes.
- **Sesión por cookie, no JWT.** Al iniciar sesión, el servidor pone una cookie `HttpOnly` llamada `__Host-ethicode_session`. **Tu código JavaScript no la ve ni la toca.** El navegador la envía solo.
- **CSRF:** toda petición que modifica datos (`POST`, `PUT`, `PATCH`, `DELETE`) con sesión iniciada debe llevar la cabecera `X-CSRF-Token`. El token viene en la respuesta de login y de `GET /auth/session`. Guárdalo **en memoria** (estado de la app), **nunca** en `localStorage`.
- **Tres roles exclusivos:** `student`, `teacher`, `admin`. El registro público siempre crea `student`. Un admin convierte cuentas en `teacher`.
- **Recursos ajenos responden 404**, no 403. Si un alumno pide una clase a la que no pertenece, recibe 404. Diseña la UI para mostrar "No encontrado" sin dar más detalles.
- **Todo error tiene el mismo formato:** `{ code, message, requestId, details }`. Usa `code` para decidir qué hacer y `message` para mostrar texto (ya viene en español).

---

## 2. Levantar el backend en tu máquina

Requisitos: Node.js 22 o superior y PostgreSQL 16 o superior **con la base en UTF-8**.

```powershell
git clone https://github.com/kikisaito/EthicodeFront.git ethicode-backend
cd ethicode-backend
npm install
```

### 2.1 Base de datos

Opción A, Docker (recomendada):

```powershell
docker compose up -d
```

Esto levanta PostgreSQL 16 en el puerto **5434** con usuario/contraseña/base `ethicode_dev` / `ethicode_dev` / `ethicode`.

Opción B, PostgreSQL instalado en Windows. **Importante:** en Windows las bases se crean por defecto en `WIN1252` y la API **se niega a arrancar** si la base no está en UTF-8. Crea la base así:

```sql
CREATE DATABASE ethicode ENCODING 'UTF8' TEMPLATE template0;
```

### 2.2 Variables de entorno

```powershell
copy .env.example .env
```

Edita `.env`:

| Variable | Valor en desarrollo | Para qué sirve |
|---|---|---|
| `DATABASE_URL` | `postgres://ethicode_dev:ethicode_dev@localhost:5434/ethicode` | Conexión a la base. |
| `APP_ORIGIN` | `http://localhost:5173` (el origen **del frontend**) | Origen exacto permitido para mutaciones y base de los enlaces de correo. |
| `TOKEN_SECRET` | Genera uno: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` | Firma de sesiones, CSRF y tokens. Mínimo 32 caracteres. |
| `COOKIE_SECURE` | `true` (**siempre**) | Las cookies `__Host-` exigen `Secure`. Chrome, Edge y Firefox aceptan cookies `Secure` en `http://localhost`. Si lo pones en `false`, el navegador **descarta** la cookie y nunca habrá sesión. |
| `PORT` | `3000` | Puerto del backend. |
| `SMTP_URL` | vacío | Sin SMTP, los correos (verificación, recuperación) **se imprimen en la consola del backend**. |

### 2.3 Crear las tablas y el primer administrador

```powershell
npm run migrate
```

```powershell
$env:ADMIN_EMAIL="admin@ethicode.mx"; $env:ADMIN_NAME="Admin"; $env:ADMIN_PASSWORD="una-contraseña-larga"; npm run create-admin
```

### 2.4 Arrancar

```powershell
npm run dev
```

Comprueba: `http://localhost:3000/health` → `{"status":"ok"}`.

### 2.5 Datos mínimos para poder probar la UI

1. **Documentos legales:** el registro exige aceptar los documentos legales vigentes. Si no hay ninguno publicado, el registro acepta `acceptedDocumentIds: []`. Para probar el flujo real, inicia sesión como admin y publica el aviso y los términos (ver [17.5](#175-publicar-versión-legal)). Carga **los textos originales revisados**; la API no inventa texto legal.
2. **Un profesor:** registra una cuenta normal, verifícala y, como admin, cámbiale el rol con `PATCH /admin/users/{id}` `{ "role": "teacher" }`.
3. **Correos en desarrollo:** busca en la consola del backend líneas `[dev-mailer]` con el enlace de verificación o recuperación.

---

## 3. Configurar el frontend (mismo origen, proxy, cookies)

### 3.1 Desarrollo con Vite

```ts
// vite.config.ts
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: false },
    },
  },
});
```

Con esto el navegador cree que habla con `http://localhost:5173/api/...` (mismo origen) y Vite reenvía al backend. En `.env` del backend: `APP_ORIGIN=http://localhost:5173`.

### 3.2 Desarrollo con Next.js

```js
// next.config.js
module.exports = {
  async rewrites() {
    return [{ source: '/api/:path*', destination: 'http://localhost:3000/api/:path*' }];
  },
};
```

`APP_ORIGIN=http://localhost:3001` (o el puerto donde corra Next). El backend debe ir en otro puerto (`PORT=3000`).

### 3.3 Producción

Sirve el frontend y la API bajo el mismo dominio (por ejemplo, `https://ethicode.mx` para el frontend y `https://ethicode.mx/api/v1` hacia el backend, mediante un proxy inverso como Nginx, Caddy o las rewrites del proveedor). `APP_ORIGIN=https://ethicode.mx`, `TRUST_PROXY=true`.

### 3.4 Reglas de oro

- Usa **rutas relativas**: `fetch('/api/v1/...')`. Nunca `http://localhost:3000/...` directo desde el navegador (sería otro origen y fallaría).
- Usa `credentials: 'same-origin'` (es el valor por defecto de `fetch`; con axios no hace falta `withCredentials` si es mismo origen).
- El navegador añade solo la cabecera `Origin` en peticiones `POST/PUT/PATCH/DELETE`. No la pongas tú.

### 3.5 Rutas del frontend que el backend da por hechas

Los correos que envía el backend enlazan a estas rutas **del frontend**, con el token en el *hash* (`#`), para que no viaje en logs de servidores:

| Ruta del frontend | Qué debe hacer |
|---|---|
| `/verificar-correo#token=XXXX` | Leer `token` de `location.hash` y llamar `POST /api/v1/auth/verify-email`. |
| `/restablecer#token=XXXX` | Leer `token` de `location.hash`, pedir la nueva contraseña y llamar `POST /api/v1/auth/reset-password`. |

```ts
const token = new URLSearchParams(location.hash.slice(1)).get('token');
```

---

## 4. Cliente HTTP de referencia (copiar y pegar)

```ts
// src/api/client.ts
export type ApiError = {
  status: number;
  code: string;
  message: string;
  requestId: string;
  details: { field?: string; issue: string }[];
  retryAfter?: number;
};

let csrfToken: string | null = null;
export const setCsrf = (t: string | null) => { csrfToken = t; };

type Opts = { body?: unknown; headers?: Record<string, string>; idempotencyKey?: string };

export async function api<T = unknown>(method: string, path: string, opts: Opts = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  const isMutation = method !== 'GET';
  // POST/PUT/PATCH llevan siempre JSON (aunque sea {}); DELETE va sin cuerpo.
  const sendBody = isMutation && method !== 'DELETE';
  if (sendBody) headers['Content-Type'] = 'application/json';
  if (isMutation && csrfToken) headers['X-CSRF-Token'] = csrfToken;
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

  const res = await fetch(`/api/v1${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: sendBody ? JSON.stringify(opts.body ?? {}) : undefined,
  });

  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err: ApiError = {
      status: res.status,
      code: data?.code ?? 'UNKNOWN',
      message: data?.message ?? 'Error inesperado.',
      requestId: data?.requestId ?? '',
      details: data?.details ?? [],
      retryAfter: res.headers.get('Retry-After') ? Number(res.headers.get('Retry-After')) : undefined,
    };
    if (res.status === 401) onUnauthenticated();
    throw err;
  }
  return data as T;
}

/** Llamar al recibir 401: limpiar estado y mandar al login. */
function onUnauthenticated() {
  setCsrf(null);
  // p. ej. router.push('/login')
}

// Atajos
export const get = <T>(p: string) => api<T>('GET', p);
export const post = <T>(p: string, body?: unknown, o: Omit<Opts, 'body'> = {}) => api<T>('POST', p, { ...o, body });
export const put = <T>(p: string, body?: unknown) => api<T>('PUT', p, { body });
export const patch = <T>(p: string, body?: unknown) => api<T>('PATCH', p, { body });
export const del = (p: string) => api<void>('DELETE', p);
```

**Al cargar la aplicación** (o al refrescar la página), recupera la sesión:

```ts
async function bootstrap() {
  try {
    const s = await get<SessionResponse>('/auth/session');
    setCsrf(s.csrfToken);
    return s.user;            // hay sesión
  } catch (e) {
    return null;              // 401 → no hay sesión: mostrar login o vista pública
  }
}
```

> **Importante:** envía siempre `{}` como cuerpo en `POST` sin datos (iniciar intento, logout, generar código…). Una petición con `Content-Type: application/json` y cuerpo vacío responde **400**.

---

## 5. Convenciones de la API

### 5.1 Formato de datos

- **JSON en camelCase.** Ejemplo: `createdAt`, `passingScore`.
- **IDs:** UUID v4 en texto.
- **Fechas:** ISO 8601 en UTC, por ejemplo `"2026-12-15T05:59:00.000Z"`. Al **enviar** fechas, deben incluir zona (`Z` u `-06:00`). **Muéstralas en `America/Mexico_City`**:

```ts
const fmt = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'medium', timeStyle: 'short' });
fmt.format(new Date(iso));
```

- **Campos desconocidos se rechazan (422).** Esto aplica a cuerpos **y a parámetros de consulta**. No envíes campos de más, ni `?foo=bar` que la ruta no admita.
- **PATCH:** envía solo los campos que cambian. Un PATCH vacío (`{}`) responde 422.
- **`null` explícito** solo donde la guía lo indica (por ejemplo, `maxAttempts: null` = ilimitados, `studentNumber: null` = quitar matrícula).
- **Tamaño máximo del cuerpo:** 1 MiB (si se excede: 413).
- **Texto:** no se aceptan el carácter nulo (`\u0000`) ni UTF-16 inválido (422).

### 5.2 Paginación

Todas las listas aceptan `?page=1&pageSize=20` (`pageSize` máximo 100) y responden:

```json
{ "items": [ ... ], "page": 1, "pageSize": 20, "total": 57 }
```

- Sin resultados: `200` con `items: []` y `total: 0` (nunca 404).
- Páginas totales: `Math.ceil(total / pageSize)`.
- Orden estable: más reciente primero. Módulos y actividades se ordenan por `position`.

### 5.3 Límites de uso (429)

| Límite | Valor |
|---|---|
| Inicio de sesión | 10 intentos / 15 min por correo y origen |
| Envío de correos (registro, reenvío, recuperación) | 3 / hora por destinatario y origen (en silencio: la respuesta sigue siendo 202) |
| General | 120 peticiones / minuto por sesión (o por IP si no hay sesión) |

La respuesta 429 trae la cabecera `Retry-After` (segundos). Muestra algo como: "Demasiados intentos. Intenta de nuevo en N segundos."

### 5.4 Idempotencia (opcional pero recomendada)

En **iniciar intento** y **enviar intento** puedes mandar `Idempotency-Key: <uuid v4>`. Si la red falla y reintentas con **la misma clave y el mismo cuerpo**, recibes la respuesta original (cabecera `Idempotent-Replayed: true`) en lugar de duplicar el envío. La clave vive 24 h.

```ts
const key = crypto.randomUUID();      // generarla UNA vez por acción del usuario
await post(`/attempts/${id}/submit`, { revision }, { idempotencyKey: key });
// si falla por red, reintentar con la MISMA key
```

Reusar la clave con otro cuerpo responde `422 IDEMPOTENCY_KEY_REUSED`.

---

## 6. Errores: formato y catálogo de códigos

```json
{
  "code": "VALIDATION_ERROR",
  "message": "Campo inválido o faltante: email.",
  "requestId": "4c1e0f9a-....",
  "details": [{ "field": "email", "issue": "Invalid email address" }]
}
```

- `details[].field` usa notación con puntos (`questions.2.options.0.id`). Úsalo para **marcar el campo** en el formulario.
- Muestra el `requestId` en errores 500 ("Código de soporte: …").

### 6.1 Por estado HTTP

| HTTP | Significado | Qué hacer en la UI |
|---|---|---|
| 400 | JSON inválido o URL mal formada | Error de programación: revisa la petición. |
| 401 | Sin sesión o sesión vencida/revocada | Limpiar estado y llevar a `/login`. |
| 403 | Rol insuficiente, CSRF u Origin inválido, cuenta no verificada/inactiva | Según `code` (ver tabla). |
| 404 | No existe **o no tienes acceso** | "No encontrado". |
| 409 | Conflicto de estado (ver códigos) | Mensaje específico; a menudo recargar datos. |
| 413 / 414 / 415 | Cuerpo muy grande / URL muy larga / no es JSON | Error de programación. |
| 422 | Validación | Marcar campos con `details`. |
| 429 | Límite de uso | Esperar `Retry-After`. |
| 500 | Error interno | Mensaje genérico + `requestId`. |

### 6.2 Catálogo de `code`

| code | HTTP | Cuándo ocurre / qué mostrar |
|---|---|---|
| `BAD_REQUEST` | 400 | JSON mal formado o URL inválida. |
| `UNAUTHENTICATED` | 401 | Sin sesión, o "Correo o contraseña incorrectos." en login. |
| `FORBIDDEN` | 403 | El rol no puede hacer esa acción. |
| `CSRF_INVALID` | 403 | Falta o es incorrecto `X-CSRF-Token`. Llama `GET /auth/session` y reintenta una vez. |
| `ORIGIN_REJECTED` | 403 | La petición no viene del origen configurado (revisa proxy y `APP_ORIGIN`). |
| `EMAIL_NOT_VERIFIED` | 403 | Login correcto pero falta verificar el correo → ofrecer "Reenviar verificación". |
| `ACCOUNT_INACTIVE` | 403 | Cuenta suspendida o cerrada. |
| `FILTER_FORBIDDEN` | 403 | Un alumno intentó filtrar por otro alumno. |
| `NOT_FOUND` | 404 | No existe o fuera de alcance. |
| `VALIDATION_ERROR` | 422 | Datos inválidos; ver `details`. |
| `TOKEN_INVALID` | 422 | Enlace de verificación/recuperación inválido o vencido. |
| `INVITE_INVALID` | 422 | Código de clase inválido o vencido. |
| `ANSWERS_INCOMPLETE` | 422 | Faltan respuestas al enviar. Si falta la postura en un análisis de privacidad, el mensaje es **"Debe seleccionar una postura para continuar."** (RF-03). |
| `IDEMPOTENCY_KEY_REUSED` | 422 | Misma `Idempotency-Key` con otro cuerpo. |
| `STUDENT_NUMBER_TAKEN` | 409 | Matrícula ya registrada en ese dominio. |
| `ENROLLMENT_REMOVED` | 409 | El alumno fue dado de baja; debe pedir al profesor que lo reinscriba. |
| `CLASS_ARCHIVED` | 409 | La clase está archivada (solo lectura). |
| `POSITION_TAKEN` | 409 | Ya hay un módulo activo en esa posición. |
| `TITLE_TAKEN` | 409 | Ya tienes un contenido no archivado con ese título (se ignoran mayúsculas, acentos compatibles y espacios extra). |
| `CONTENT_ARCHIVED` | 409 | No se pueden crear versiones de un contenido archivado. |
| `INVALID_TRANSITION` | 409 | Cambio de estado de contenido no permitido. |
| `CONTENT_NOT_PUBLISHED` | 409 | Solo se asigna contenido publicado. |
| `POLICY_FROZEN` | 409 | La actividad ya tiene intentos o lecciones completadas: política y fechas ya no cambian. |
| `MODULE_ARCHIVED` | 409 | El módulo está archivado. |
| `NOT_A_LESSON` | 409 | Se intentó "completar" algo que no es lección. |
| `NOT_AN_EVALUATION` | 409 | Se intentó iniciar un intento en una lección. |
| `WINDOW_CLOSED` | 409 | Fuera de la ventana de la actividad (no abierta o vencida). |
| `ATTEMPT_OPEN` | 409 | Ya hay un intento abierto. `details[0].issue` **contiene el id del intento abierto** → ofrecer "Continuar intento". |
| `ATTEMPTS_EXHAUSTED` | 409 | Sin intentos restantes. |
| `REVISION_MISMATCH` | 409 | Alguien (otra pestaña) modificó el intento. Recargar el intento y reintentar. `details[0].issue` dice la revisión actual. |
| `ATTEMPT_CLOSED` | 409 | El intento ya fue enviado. |
| `ATTEMPT_NOT_SUBMITTED` | 409 | El profesor intentó calificar un intento en curso. |
| `ATTEMPT_NOT_GRADED` | 409 | Revisión solicitada sobre una nota aún no publicada. |
| `REVIEW_ALREADY_OPEN` | 409 | Ya hay una solicitud de revisión abierta para ese intento. |
| `BADGE_ARCHIVED` | 409 | La insignia está archivada. |
| `AWARD_EXISTS` | 409 | El alumno ya tiene esa insignia activa. |
| `LAST_ADMIN` | 409 | No se puede quitar al último administrador activo. |
| `TEACHER_HAS_ACTIVE_CLASSES` | 409 | Archiva sus clases antes de cambiarle el rol. |
| `STUDENT_HAS_ACTIVE_ENROLLMENTS` | 409 | Da de baja sus inscripciones antes de cambiarle el rol. |
| `LEGAL_VERSION_EXISTS` | 409 | Ya existe esa versión para ese tipo de documento. |
| `REQUEST_CLOSED` | 409 | La solicitud de privacidad ya está cerrada. |
| `RATE_LIMITED` | 429 | Ver `Retry-After`. |
| `PAYLOAD_TOO_LARGE` | 413 | Cuerpo > 1 MiB. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | Falta `Content-Type: application/json`. |
| `INTERNAL` | 500 | Error interno. |

---

## 7. Autenticación y sesión

### 7.1 Flujo completo

```
Registro (202) → correo con enlace → /verificar-correo#token → verify-email (200)
→ Login (200, cookie + csrfToken) → usar la app → Logout (204)

Olvidé contraseña: forgot-password (202) → correo → /restablecer#token → reset-password (200) → Login
```

### 7.2 `POST /auth/register` — público

```json
{
  "name": "Ana López",
  "email": "ana@ids.upchiapas.edu.mx",
  "password": "mínimo-12-caracteres",
  "studentNumber": "243776",
  "acceptedDocumentIds": ["<id privacy vigente>", "<id terms vigente>"],
  "ageDeclaration": true,
  "preferences": { "notifications": false, "anonymousStatistics": false }
}
```

| Campo | Regla |
|---|---|
| `name` | 1–200 caracteres. |
| `email` | Correo válido; se guarda en minúsculas. Cualquier dominio. |
| `password` | 12–128 caracteres. |
| `studentNumber` | **Opcional.** 6–20 dígitos. **Solo** si el correo es del dominio institucional (`ids.upchiapas.edu.mx`); con otro dominio → 422. |
| `acceptedDocumentIds` | Debe contener **exactamente** los IDs de `GET /legal-documents` (todos los vigentes). Si no hay documentos publicados: `[]`. |
| `ageDeclaration` | Debe ser `true` (casilla obligatoria "soy mayor de 18 o tengo autorización de mi tutor"). |
| `preferences` | Opcional. Si se omite, todo `false`. |

**UI del registro (obligatorio por el aviso de privacidad):**
- Muestra el **aviso de privacidad simplificado** y enlaces a los documentos completos (`GET /legal-documents` trae `title` y `body`).
- Casilla de aceptación del aviso y los términos: **desmarcada por defecto** y obligatoria.
- Casilla de declaración de edad: desmarcada por defecto y obligatoria.
- Casillas opcionales de notificaciones y estadísticas anónimas: **desmarcadas por defecto**.

**Respuesta:** siempre `202 { "message": "Si los datos son válidos, recibirá un correo para verificar su cuenta." }`, **aunque el correo ya exista** (para no revelar cuentas). Muestra una pantalla de "Revisa tu correo".

> **Verificación desactivada (`REQUIRE_EMAIL_VERIFICATION=false`, así está hoy en producción):** la respuesta es `202 { "message": "Registro recibido. Ya puede iniciar sesión." }`, no se envía correo y la cuenta puede iniciar sesión de inmediato. En ese modo, tras registrarse, lleva al usuario al login (o inicia sesión con los mismos datos) en lugar de mostrar "Revisa tu correo". `EMAIL_NOT_VERIFIED` no se produce y "Reenviar verificación" no hace nada.

Errores posibles: 422 (validación), 409 `STUDENT_NUMBER_TAKEN`.

### 7.3 `POST /auth/verify-email` — público

`{ "token": "<del hash>" }` → `200 { "message": "Correo verificado. Ya puede iniciar sesión." }`. Token de un solo uso, válido 24 h. Inválido/usado/vencido → `422 TOKEN_INVALID` (ofrece "Reenviar verificación").

### 7.4 `POST /auth/resend-verification` — público

`{ "email": "..." }` → siempre `202`. Invalida el enlace anterior.

### 7.5 `POST /auth/login` — público

`{ "email": "...", "password": "..." }` →

```json
{
  "user": {
    "id": "uuid", "name": "Ana López", "email": "ana@...", "role": "student",
    "status": "active", "studentNumber": "243776", "institutionDomain": "ids.upchiapas.edu.mx",
    "emailVerified": true, "createdAt": "2026-11-29T18:00:00.000Z"
  },
  "csrfToken": "....",
  "expiresAt": "2026-11-30T02:00:00.000Z"
}
```

- Guarda `csrfToken` con `setCsrf()` y `user` en el estado global.
- La sesión dura **8 horas** (`expiresAt`). Al vencer, cualquier petición da 401.
- Errores: `401` credenciales inválidas (mensaje genérico), `403 EMAIL_NOT_VERIFIED`, `403 ACCOUNT_INACTIVE`, `429`.

### 7.6 `GET /auth/session` — autenticado

Misma forma que el login (`user`, `csrfToken`, `expiresAt`). Úsalo **al arrancar la app** y cuando recibas `CSRF_INVALID`.

### 7.7 `POST /auth/logout` — autenticado

Cuerpo `{}` → `204`. Borra la cookie. Limpia el estado local.

### 7.8 `POST /auth/forgot-password` — público

`{ "email": "..." }` → siempre `202`. El enlace dura **15 minutos** y sirve una sola vez.

### 7.9 `POST /auth/reset-password` — público

`{ "token": "...", "newPassword": "12-128 caracteres" }` → `200`. **Cierra todas las sesiones** del usuario. Envía a login. Token inválido → `422 TOKEN_INVALID`.

### 7.10 Proteger rutas en el frontend

```ts
// después de bootstrap()
if (!user) redirect('/login');
if (route.requiresRole && !route.requiresRole.includes(user.role)) redirect('/inicio');
```

La protección real la hace el backend; esto es solo para no mostrar pantallas inútiles.

---

## 8. Cuenta, preferencias, documentos legales y privacidad

### 8.1 Perfil

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/me` | — | `User` |
| PATCH | `/me` | `{ "name"?: string, "studentNumber"?: string \| null }` | `User` |
| POST | `/me/change-password` | `{ "currentPassword", "newPassword" }` | `200 { message }` y **cierra todas las sesiones** (redirigir a login) |

- El correo y el rol **no** se cambian por aquí.
- `studentNumber` solo si el correo es institucional; `null` lo elimina. Duplicada → `409 STUDENT_NUMBER_TAKEN`.
- Contraseña actual incorrecta → `401` (en este caso **no** cierres la sesión en la UI: muestra "Contraseña actual incorrecta").

### 8.2 Preferencias (finalidades secundarias del aviso)

| Método | Ruta | Cuerpo / Respuesta |
|---|---|---|
| GET | `/me/preferences` | `{ "notifications": false, "anonymousStatistics": false }` |
| PUT | `/me/preferences` | Mismo objeto, **ambos campos obligatorios**. |

Nacen en `false`. El progreso del alumno no depende de ellas.

### 8.3 Documentos legales y consentimiento

| Método | Ruta | Acceso | Respuesta |
|---|---|---|---|
| GET | `/legal-documents` | público | `{ items: LegalDocument[] }` (solo vigentes: uno `privacy` y uno `terms`). No está paginado. |
| GET | `/me/consents` | titular | Paginado: `{ id, acceptedAt, document: { id, type, version, title, isCurrent } }` |
| POST | `/me/consents` | titular | `{ "documentId" }` → `201` (nuevo) o `200` (ya existía): `{ id, documentId, acceptedAt }` |

**Nueva versión de un documento:** al iniciar sesión, compara los `id` de `GET /legal-documents` con los `document.id` de `GET /me/consents`. Si falta alguno vigente, muestra un modal "Actualizamos nuestro aviso de privacidad" y llama `POST /me/consents` al aceptar.

### 8.4 Solicitudes de privacidad (derechos ARCO)

| Método | Ruta | Cuerpo |
|---|---|---|
| POST | `/me/privacy-requests` | `{ "type": "access" \| "rectification" \| "cancellation" \| "opposition" \| "revocation" \| "portability", "description": "texto (1-4000)" }` → `201 PrivacyRequest` |
| GET | `/me/privacy-requests` | Paginado `PrivacyRequest[]` |

Estados: `received` → `in_review` → `resolved` / `rejected`. Muestra `response` cuando exista. **No pidas ni subas identificaciones oficiales**: la API no acepta archivos.

Etiquetas sugeridas: `access` Acceso · `rectification` Rectificación · `cancellation` Cancelación · `opposition` Oposición · `revocation` Revocación del consentimiento · `portability` Portabilidad.

---

## 9. Inicio (dashboard)

`GET /dashboard` — autenticado.

```json
{
  "role": "student",
  "activeClasses": 2,
  "upcoming": [
    { "assignmentId": "uuid", "classId": "uuid", "className": "Ética 2026", "title": "Cuestionario LFPDPPP",
      "type": "quiz", "opensAt": null, "dueAt": "2026-12-15T05:59:00.000Z" }
  ],
  "recentAwards": [
    { "awardId": "uuid", "classId": "uuid", "badgeName": "Guardián", "iconKey": "shield", "awardedAt": "..." }
  ],
  "pendingReviews": []
}
```

- Máximo 5 elementos por lista.
- **Alumno:** `upcoming` son actividades abiertas que aún no entregó/completó, ordenadas por fecha de cierre (sin fecha al final). `pendingReviews` siempre `[]`.
- **Profesor/admin:** `upcoming` son actividades publicadas de **sus** clases con cierre futuro; `pendingReviews` son entregas por calificar o con revisión solicitada (más antiguas primero):

```json
{ "attemptId": "uuid", "assignmentId": "uuid", "classId": "uuid", "title": "...", "studentName": "Ana",
  "status": "submitted", "reviewRequested": false, "submittedAt": "..." }
```

---

## 10. Clases, miembros y módulos

### 10.1 Clases

| Método | Ruta | Acceso | Cuerpo | Respuesta |
|---|---|---|---|---|
| GET | `/classes?status=active\|archived` | autenticado | — | Paginado `Class[]`. Alumno: clases con inscripción activa. Profesor: las suyas. Admin: todas. |
| POST | `/classes` | teacher, admin | `{ "name": "1-200", "description"?: "0-4000" }` | `201 Class` (el creador es el profesor responsable) |
| GET | `/classes/{classId}` | miembro activo, propietario, admin | — | `Class` |
| PATCH | `/classes/{classId}` | propietario, admin | `{ "name"?, "description"?, "status"?: "active" \| "archived" }` | `Class` |

```json
{
  "id": "uuid", "name": "Ética Profesional 2026", "description": "Grupo A", "status": "active",
  "teacher": { "id": "uuid", "name": "Prof. Ruiz" }, "createdAt": "...",
  "invitationExpiresAt": "2026-12-06T...Z", "activeStudents": 31
}
```

`invitationExpiresAt` y `activeStudents` **solo** aparecen para el propietario/admin.

**Clase archivada = solo lectura.** Mientras esté archivada solo se permite `PATCH { "status": "active" }`; cualquier otra modificación de la clase o su contenido responde `409 CLASS_ARCHIVED`. Archivar invalida el código de ingreso.

### 10.2 Código de ingreso e inscripción

| Método | Ruta | Acceso | Cuerpo | Respuesta |
|---|---|---|---|---|
| POST | `/classes/{classId}/invitation` | propietario, admin | `{}` | `201 { "code": "7K3M9QX2AB", "expiresAt": "..." }` |
| POST | `/classes/join` | student | `{ "code": "7K3M9QX2AB" }` | `201` (nueva) o `200` (ya inscrito): `{ classId, studentId, status: "active", joinedAt }` |

- El código **solo se muestra una vez** (en la respuesta de `invitation`). Dura 7 días. Generar otro reemplaza al anterior. Muestra un botón "Copiar" y "Generar nuevo código".
- Al unirse, el código no distingue mayúsculas y tolera guiones/espacios (`7k3m-9qx2-ab` funciona).
- Errores de `join`: `422 INVITE_INVALID`, `409 ENROLLMENT_REMOVED` (fue dado de baja; solo el profesor puede reinscribirlo).
- Tras unirse, navega a `/clases/{classId}`.

### 10.3 Miembros (solo propietario/admin)

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/classes/{classId}/members?q=&status=active\|removed` | — | Paginado `Member[]` |
| POST | `/classes/{classId}/members` | `{ "email": "..." }` **o** `{ "studentId": "uuid" }` (solo uno) | `201 Member` |
| DELETE | `/classes/{classId}/members/{studentId}` | — | `204` |

```json
{ "student": { "id": "uuid", "name": "Ana", "email": "ana@...", "studentNumber": "243776" },
  "status": "active", "joinedAt": "...", "removedAt": null }
```

- `q` busca por nombre o correo (parcial) o por matrícula (exacta).
- Inscribir solo funciona con cuentas **estudiante verificadas y activas**; otro caso → 404. Si el alumno estaba dado de baja, se **reactiva** conservando su historial.
- Dar de baja es lógico: el alumno pierde acceso a la clase; el profesor sigue viendo sus entregas.
- Los alumnos **no** pueden listar compañeros (403).

### 10.4 Módulos

| Método | Ruta | Acceso | Cuerpo | Respuesta |
|---|---|---|---|---|
| GET | `/classes/{classId}/modules?status=` | miembro, propietario, admin | — | Paginado `Module[]` ordenado por `position` (el alumno solo ve activos; el filtro `status` solo aplica a gestores) |
| POST | `/classes/{classId}/modules` | propietario, admin | `{ "title": "1-200", "description"?: "...", "position": 1..10000 }` | `201 Module` |
| PATCH | `/classes/{classId}/modules/{moduleId}` | propietario, admin | `{ "title"?, "description"?, "position"?, "status"?: "active" \| "archived" }` | `Module` |

```json
{ "id": "uuid", "classId": "uuid", "title": "Privacidad", "description": "", "position": 1, "status": "active" }
```

- `position` es única entre módulos activos de la clase (`409 POSITION_TAKEN`). Para reordenar dos módulos, mueve uno a una posición libre temporal (p. ej. 9999), luego el otro, y luego el primero.
- **Archivar un módulo archiva todas sus actividades.** Confirma con el profesor antes de hacerlo.

---

## 11. Contenido (biblioteca del profesor)

Solo `teacher` y `admin`. El profesor solo ve y edita **su** contenido.

### 11.1 Tipos y reglas

| Tipo | Uso | Reglas |
|---|---|---|
| `lesson` | Lectura breve | **Sin preguntas** (`questions: []`, `answerKeys: []`). |
| `quiz` | Cuestionario | **Entre 3 y 5 preguntas.** |
| `exercise` | Ejercicio de código/pseudocódigo | Al menos **una** pregunta `privacy_analysis`. |

Reglas comunes:
- `sources`: al menos **una fuente oficial** `{ "label", "url" }` con URL **https**.
- Cada pregunta tiene **exactamente una** clave de respuesta (`answerKeys`) del mismo tipo, con `explanation` y `source` (cada explicación cita su fuente).
- IDs de preguntas y opciones: `^[A-Za-z0-9_-]{1,40}$`, únicos dentro de la versión. Sugerencia: `q1`, `q2`…; opciones `a`, `b`, `c`.
- `points` > 0 y ≤ 100 por pregunta.
- El título normalizado es **único por profesor** entre contenidos no archivados (`409 TITLE_TAKEN`).
- **Ningún fragmento de código se ejecuta**: solo se muestra.

### 11.2 Preguntas (`questions`) — lo que también verá el alumno

```jsonc
// Opción única
{ "id": "q1", "type": "single_choice", "prompt": "¿El sistema requiere consentimiento?", "points": 1,
  "options": [ { "id": "a", "text": "Sí" }, { "id": "b", "text": "No" } ] }   // 2 a 8 opciones

// Análisis de privacidad sobre código o pseudocódigo
{ "id": "p1", "type": "privacy_analysis", "prompt": "¿Este código viola la privacidad?", "points": 2,
  "language": "pseudocode",            // "code" | "pseudocode"
  "snippet": "leer correo\nlog(correo)\nguardar",
  "requireLines": true }               // si true, el alumno debe marcar líneas vulnerables

// Respuesta corta (fuerza corrección manual)
{ "id": "t1", "type": "short_text", "prompt": "Justifica tu respuesta", "points": 1, "maxLength": 2000 }
```

### 11.3 Claves (`answerKeys`) — **nunca** las ve el alumno

```jsonc
{ "questionId": "q1", "type": "single_choice", "correctOptionId": "a",
  "explanation": "La LFPDPPP exige consentimiento…", "source": { "label": "LFPDPPP art. 8", "url": "https://..." } }

{ "questionId": "p1", "type": "privacy_analysis", "violatesPrivacy": true, "vulnerableLines": [2],
  "explanation": "Registra datos personales en logs.", "source": { "label": "...", "url": "https://..." } }

{ "questionId": "t1", "type": "short_text", "modelAnswer": "Opcional, para el profesor",
  "explanation": "Principio de minimización.", "source": { "label": "...", "url": "https://..." } }
```

Las líneas se numeran desde **1** dividiendo `snippet` por `\n`. Si `requireLines` es `true` y `violatesPrivacy` es `true`, `vulnerableLines` no puede estar vacío.

### 11.4 Endpoints

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/contents?type=&status=&q=&ownerId=` | — | Paginado `Content[]` (`ownerId` solo para admin) |
| POST | `/contents` | `ContentInput` (con `type`) | `201 Content` + `version` (versión 1 completa) |
| GET | `/contents/{contentId}` | — | `Content` + `version` (última versión completa, con claves) |
| GET | `/contents/{contentId}/versions` | — | Paginado `ContentVersion[]` (más nueva primero, con claves) |
| POST | `/contents/{contentId}/versions` | `ContentInput` sin `type` (o con el mismo `type`) | `201 ContentVersion` |
| PATCH | `/contents/{contentId}` | `{ "status": "draft" \| "published" \| "archived" }` | `Content` |

```jsonc
// ContentInput
{
  "type": "quiz",
  "title": "Cuestionario LFPDPPP",
  "body": "Texto de la lectura o del caso (markdown/texto plano, hasta 100 000 caracteres)",
  "sources": [ { "label": "LFPDPPP (DOF)", "url": "https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf" } ],
  "questions": [ ... ],
  "answerKeys": [ ... ]
}

// Content
{ "id": "uuid", "owner": { "id": "uuid", "name": "Prof. Ruiz" }, "type": "quiz", "title": "...",
  "status": "draft", "latestVersionId": "uuid", "latestVersion": 3, "createdAt": "..." }

// ContentVersion
{ "id": "uuid", "contentId": "uuid", "type": "quiz", "version": 3, "title": "...", "body": "...",
  "sources": [...], "questions": [...], "answerKeys": [...], "createdAt": "..." }
```

**"Editar" = crear una versión nueva.** Las versiones son inmutables. Las actividades ya asignadas siguen usando la versión que se asignó; si el profesor quiere que los alumnos vean la nueva, debe crear **otra actividad** con la nueva `contentVersionId`. Explícalo en la UI del editor.

**Transiciones de estado permitidas:**

```
draft ──► published ──► archived ──► draft
  └─────────────────────► archived
```

Otra transición → `409 INVALID_TRANSITION`. Archivar impide nuevas asignaciones, pero las existentes siguen funcionando. Restaurar (`archived → draft`) puede dar `409 TITLE_TAKEN` si el título ya se reutilizó.

**Editor recomendado:** valida en el cliente las mismas reglas (3–5 preguntas en quiz, al menos una fuente, una clave por pregunta) para dar retroalimentación inmediata, y muestra los `details[].field` del 422 junto al campo correspondiente.

---

## 12. Actividades (asignaciones)

Una actividad = una **versión fija** de contenido, asignada a un **módulo** de una **clase**, con la **política** del profesor.

### 12.1 Política (`policy`)

| Campo | Tipo | Significado |
|---|---|---|
| `passingScore` | 0–100 (2 decimales) | Calificación mínima para acreditar. |
| `maxAttempts` | entero ≥ 1 o `null` | `null` = ilimitados. |
| `gradeStrategy` | `best` \| `latest` | Nota efectiva: la mejor o la última calificada. |
| `gradingMode` | `automatic` \| `manual` | Si hay preguntas `short_text`, se fuerza manual. |
| `feedbackRelease` | `after_grading` \| `after_close` | Cuándo ve el alumno nota y retroalimentación. `after_close` **requiere** `dueAt`. |
| `required` | boolean | Si cuenta para el porcentaje de progreso. |

No hay valores por defecto del sistema: el profesor elige todo. Para **lecciones** la política no se usa para calificar, pero es obligatoria; envía, por ejemplo: `{ "passingScore": 0, "maxAttempts": null, "gradeStrategy": "best", "gradingMode": "automatic", "feedbackRelease": "after_grading", "required": true }`.

### 12.2 Endpoints

| Método | Ruta | Acceso | Cuerpo | Respuesta |
|---|---|---|---|---|
| GET | `/classes/{classId}/assignments?moduleId=&status=` | miembro, propietario, admin | — | Paginado `Assignment[]` (alumno: solo `published`; nunca cuerpo ni soluciones) |
| POST | `/classes/{classId}/assignments` | propietario, admin | `AssignmentInput` | `201 Assignment` en estado `draft` |
| PATCH | `/assignments/{assignmentId}` | propietario, admin | `AssignmentUpdate` | `Assignment` |
| GET | `/assignments/{assignmentId}` | miembro activo, propietario, admin | — | `Assignment` + contenido para resolver |
| POST | `/assignments/{assignmentId}/completion` | student | `{}` | `200 { assignmentId, completedAt }` (solo lecciones; idempotente) |

```jsonc
// AssignmentInput
{
  "moduleId": "uuid",                 // módulo ACTIVO de esta clase
  "contentVersionId": "uuid",         // versión de un contenido PROPIO y PUBLICADO
  "position": 1,                      // orden dentro del módulo (1..10000)
  "opensAt": null,                    // null = abierta desde que se publica
  "dueAt": "2026-12-15T05:59:00Z",    // null = sin cierre
  "policy": { "passingScore": 70, "maxAttempts": 3, "gradeStrategy": "best",
              "gradingMode": "manual", "feedbackRelease": "after_grading", "required": true }
}

// AssignmentUpdate (todo opcional, al menos un campo)
{ "position"?: 2, "opensAt"?: "...", "dueAt"?: "...", "policy"?: { ...completa... },
  "status"?: "draft" | "published" | "archived" }

// Assignment (lista)
{
  "id": "uuid", "classId": "uuid", "moduleId": "uuid", "contentVersionId": "uuid",
  "content": { "id": "uuid", "type": "quiz", "title": "Cuestionario LFPDPPP", "version": 1 },
  "position": 1, "status": "published", "opensAt": null, "dueAt": "...",
  "policy": { ... }, "createdAt": "...",
  "window": "open"                    // "not_open" | "open" | "closed"
}
```

`GET /assignments/{id}` añade:

```jsonc
{
  "body": "Texto del caso...",
  "sources": [ { "label": "...", "url": "https://..." } ],
  "questions": [ ... ],               // SIN claves ni respuestas correctas
  // solo para el alumno:
  "completedAt": null,                // lecciones
  "attemptsUsed": 1,                  // cuestionarios/ejercicios
  "openAttemptId": "uuid" | null      // si hay intento en curso → botón "Continuar"
}
```

### 12.3 Reglas que la UI debe reflejar

- **Nace en `draft`.** Publica con `PATCH { "status": "published" }`. No se publica si el módulo está archivado o si `dueAt` ya pasó (422).
- **Política congelada:** después del primer intento o de la primera lección completada, cambiar `policy`, `opensAt` o `dueAt` responde `409 POLICY_FROZEN`. `position` y `status: "archived"` sí pueden cambiar. Deshabilita esos campos en el formulario cuando haya trabajo iniciado (si al guardar recibes `POLICY_FROZEN`, muestra: "Ya hay alumnos trabajando; crea una nueva actividad para cambiar las reglas").
- **Ventana:** el alumno solo puede abrir actividades publicadas con `window !== "not_open"` (si aún no abre → 404 al abrirla). Con `window === "closed"` no puede iniciar, guardar ni enviar. **No hay temporizador ni envío automático** en v1.
- `dueAt` debe ser posterior a `opensAt`.
- **Completar lección:** botón "Marcar como leída" → `POST /completion`. Repetirlo no duplica nada.

---

## 13. Intentos, respuestas y calificación

### 13.1 Ciclo de vida

```
in_progress ──(enviar)──► submitted ──(profesor califica)──► graded
     └──────────(enviar con corrección automática)─────────► graded
```

### 13.2 Endpoints

| Método | Ruta | Acceso | Cuerpo | Respuesta |
|---|---|---|---|---|
| POST | `/assignments/{assignmentId}/attempts` | student | `{}` (+ `Idempotency-Key` opcional) | `201 Attempt` |
| GET | `/assignments/{assignmentId}/attempts?studentId=&status=` | titular, propietario, admin | — | Paginado `Attempt[]` **sin** `answers` ni `feedback` |
| GET | `/attempts/{attemptId}` | titular, propietario, admin | — | `Attempt` completo (+ `gradeHistory` para el profesor) |
| PUT | `/attempts/{attemptId}/answers` | titular | `{ "revision": n, "answers": Answer[] }` | `Attempt` |
| POST | `/attempts/{attemptId}/submit` | titular | `{ "revision": n }` (+ `Idempotency-Key`) | `Attempt` |
| PUT | `/attempts/{attemptId}/grade` | propietario, admin | `{ "revision", "score", "comment", "feedback"? }` | `Attempt` |
| POST | `/attempts/{attemptId}/review-request` | titular | `{ "reason": "1-2000" }` | `201 { id, attemptId, reason, resolvedAt, createdAt }` |

```jsonc
// Attempt
{
  "id": "uuid", "assignmentId": "uuid", "classId": "uuid",
  "student": { "id": "uuid", "name": "Ana" },
  "number": 1,
  "status": "in_progress",            // "in_progress" | "submitted" | "graded"
  "revision": 0,                      // control de concurrencia (ver abajo)
  "answers": [ ... ],                 // solo en GET /attempts/{id} y respuestas de guardar/enviar
  "feedbackReleased": false,
  "score": null,                      // null si no está calificado O no liberado para el alumno
  "passed": null,                     // score >= passingScore
  "teacherComment": null,
  "feedback": [],                     // vacío hasta la liberación
  "openReviewRequest": false,
  "startedAt": "...", "submittedAt": null, "gradedAt": null,
  "gradeHistory": [ { "id", "graderId", "score", "comment", "createdAt" } ]   // solo profesor/admin
}

// Feedback (por pregunta, tras la liberación)
{ "questionId": "q1", "correct": true, "pointsEarned": 1, "pointsPossible": 1,
  "explanation": "…", "source": { "label": "…", "url": "https://…" } }
```

### 13.3 Respuestas (`answers`)

```jsonc
{ "questionId": "q1", "optionId": "a" }                                         // single_choice
{ "questionId": "p1", "violatesPrivacy": true, "lines": [2], "justification": "…" } // privacy_analysis
{ "questionId": "t1", "text": "Mi respuesta…" }                                  // short_text
```

- `PUT /answers` **reemplaza todas** las respuestas: envía siempre el arreglo completo con lo que el alumno lleva.
- Puedes guardar respuestas parciales; para **enviar**, todas las preguntas deben estar respondidas (`422 ANSWERS_INCOMPLETE`).
- En `privacy_analysis`, `violatesPrivacy` es la "postura" (sí/no). Si falta, el mensaje es **"Debe seleccionar una postura para continuar."** Muéstralo tal cual.
- `lines` solo si la pregunta tiene `requireLines: true`. Renderiza el `snippet` con números de línea y casillas para marcarlas.
- `justification` es libre; solo cuenta en corrección manual.

### 13.4 `revision`: cómo no perder respuestas

Cada intento tiene un número `revision` que **sube en 1** en cada guardado, envío o calificación. Debes mandar la `revision` que tienes; si no coincide con la del servidor → `409 REVISION_MISMATCH` (por ejemplo, el alumno tiene el intento abierto en dos pestañas).

```ts
let attempt = await post<Attempt>(`/assignments/${aid}/attempts`, {}, { idempotencyKey: crypto.randomUUID() });

// Autoguardado (p. ej. con debounce de 2 s tras cada cambio)
async function save(answers: Answer[]) {
  try {
    attempt = await put<Attempt>(`/attempts/${attempt.id}/answers`, { revision: attempt.revision, answers });
  } catch (e: any) {
    if (e.code === 'REVISION_MISMATCH') {
      attempt = await get<Attempt>(`/attempts/${attempt.id}`);   // recargar
      // avisar: "Este intento se modificó en otra pestaña. Se cargó la versión más reciente."
    } else if (e.code === 'WINDOW_CLOSED') {
      // "La actividad cerró; ya no se pueden guardar cambios."
    } else throw e;
  }
}

async function submit() {
  const key = crypto.randomUUID();
  attempt = await post<Attempt>(`/attempts/${attempt.id}/submit`, { revision: attempt.revision }, { idempotencyKey: key });
}
```

**No** mandes guardados en paralelo: encadénalos (uno a la vez), porque cada uno necesita la `revision` del anterior.

### 13.5 Iniciar o retomar

1. Al abrir la actividad (`GET /assignments/{id}`), si `openAttemptId` no es `null` → botón **Continuar** → `GET /attempts/{openAttemptId}`.
2. Si no hay intento abierto y `maxAttempts` es `null` o `attemptsUsed < maxAttempts` y `window === "open"` → botón **Iniciar intento**.
3. Si `POST /attempts` responde `409 ATTEMPT_OPEN`, toma el id de `details[0].issue` y retómalo.
4. Muestra "Intento X de Y" (`attemptsUsed`, `policy.maxAttempts`). Los intentos iniciados cuentan aunque no se envíen.

### 13.6 Qué pasa al enviar

- Corrección **automática** (y sin `short_text`): el intento queda `graded` en la misma respuesta, con `score` y `feedback` (si la liberación lo permite).
  - `single_choice`: correcta si la opción coincide.
  - `privacy_analysis`: correcta si la postura coincide y, cuando se piden líneas, si el **conjunto** de líneas es exactamente igual. Todo o nada; no hay puntos negativos.
  - `score = 100 × puntos ganados / puntos posibles`, con 2 decimales.
- Corrección **manual**: queda `submitted`. Muestra "Entregado, pendiente de calificación".

### 13.7 Liberación de la nota (`feedbackReleased`)

- `after_grading`: el alumno ve nota y retroalimentación en cuanto el intento está `graded`.
- `after_close`: aunque esté `graded`, el alumno ve `score: null`, `feedback: []` y `feedbackReleased: false` hasta que pase `dueAt`. Muestra: "Tu calificación se publicará al cierre de la actividad (fecha)".
- El profesor siempre ve todo.

### 13.8 Calificar (profesor)

**Bandeja de revisión:** `GET /assignments/{id}/attempts?status=submitted` (las entregas más antiguas aparecen primero). También sirve `pendingReviews` del dashboard.

```json
PUT /attempts/{id}/grade
{ "revision": 2, "score": 85.5, "comment": "Buen análisis; faltó citar el artículo.", "feedback": [ ...opcional... ] }
```

- `comment` es obligatorio; `score` va de 0 a 100 con 2 decimales.
- Si omites `feedback`, se conserva el anterior o se generan las explicaciones de las claves.
- Se puede re-calificar un intento `graded` (cada cambio queda en `gradeHistory`). Si había una solicitud de revisión abierta, **se resuelve automáticamente**.
- Usa la `revision` que viene en `GET /attempts/{id}`.

### 13.9 Solicitar revisión (alumno)

Solo sobre intentos `graded` con nota liberada, y una abierta a la vez por intento. Botón "Solicitar revisión" → modal con motivo → `POST /review-request`. Si `openReviewRequest` es `true`, muestra "Revisión solicitada".

---

## 14. Progreso (roadmap) y reporte PDF

### 14.1 Roadmap individual

`GET /classes/{classId}/progress/{studentId}` — el propio alumno (con inscripción activa), el profesor de la clase o un admin.

```jsonc
{
  "classId": "uuid",
  "student": { "id": "uuid", "name": "Ana", "studentNumber": "243776", "enrollmentStatus": "active" },
  "generatedAt": "...",
  "completionPercent": 66.67,
  "accreditationPercent": 33.33,
  "requiredTotal": 3,
  "modules": [
    {
      "id": "uuid", "title": "Privacidad", "position": 1, "status": "active",
      "items": [
        {
          "assignmentId": "uuid", "moduleId": "uuid", "position": 1, "title": "Cuestionario LFPDPPP",
          "type": "quiz", "required": true, "archived": false, "countsTowardProgress": true,
          "status": "accredited", "score": 100, "passingScore": 70, "attemptsUsed": 2,
          "dueAt": "...", "lastActivityAt": "..."
        }
      ]
    }
  ]
}
```

**Estados (`status`) y etiquetas sugeridas:**

| status | Etiqueta | Significado |
|---|---|---|
| `pending` | Pendiente | Sin interacción. |
| `in_progress` | En curso | Hay un intento abierto. |
| `submitted` | Entregado | Enviado y sin nota (o nota aún no liberada para el alumno). |
| `graded` | Calificado, no acreditado | Nota efectiva por debajo de `passingScore`. |
| `accredited` | Acreditado | Nota efectiva ≥ `passingScore`. |
| `completed` | Completada | Lección leída. |

- `score` es la **nota efectiva** según `best`/`latest`. Si hay un intento posterior pendiente de calificar, se informa en la lista de intentos, no aquí.
- `completionPercent` = (lecciones completadas + evaluaciones entregadas) / actividades **publicadas y obligatorias**.
- `accreditationPercent` = (lecciones completadas + evaluaciones acreditadas) / mismo total.
- Si no hay obligatorias, ambos son `0` (`requiredTotal: 0`): muestra "Sin actividades obligatorias aún".
- Las actividades `archived: true` (históricas) y las opcionales se muestran, pero no cuentan (`countsTowardProgress: false`). Muéstralas atenuadas.

### 14.2 Progreso del grupo (profesor/admin)

`GET /classes/{classId}/progress?status=active|removed` — paginado, ordenado por nombre:

```json
{ "student": { "id": "uuid", "name": "Ana", "studentNumber": "243776" }, "enrollmentStatus": "active",
  "completionPercent": 66.67, "accreditationPercent": 33.33, "requiredTotal": 3,
  "statusCounts": { "accredited": 1, "submitted": 1, "pending": 1 } }
```

Ideal para una tabla con barras de progreso; al hacer clic, abre el roadmap individual.

### 14.3 Reporte PDF

`GET /classes/{classId}/progress/{studentId}/pdf` → `application/pdf` (descarga). Se genera al momento y no se guarda en el servidor.

Lo más simple, como la cookie viaja sola en mismo origen:

```html
<a href="/api/v1/classes/{classId}/progress/{studentId}/pdf" download>Descargar reporte de avance</a>
```

O con `fetch` + `blob` si quieres mostrar un spinner. **Llámalo "Reporte de avance", nunca "constancia", "certificado" ni "diploma"**: el propio PDF aclara que no es un certificado.

---

## 15. Insignias

| Método | Ruta | Acceso | Cuerpo | Respuesta |
|---|---|---|---|---|
| GET | `/classes/{classId}/badges?status=` | miembro, propietario, admin | — | Paginado `Badge[]` (alumno: solo activas) |
| POST | `/classes/{classId}/badges` | propietario, admin | `{ "name": "1-200", "description": "1-2000", "iconKey": "book" \| "shield" \| "star" \| "code" \| "trophy" }` | `201 Badge` |
| DELETE | `/badges/{badgeId}` | propietario, admin | — | `204` (archiva; los premios ya dados se conservan) |
| POST | `/badges/{badgeId}/awards` | propietario, admin | `{ "studentId": "uuid", "reason": "1-2000" }` | `201 Award` |
| GET | `/classes/{classId}/awards?studentId=&includeRevoked=true` | titular, propietario, admin | — | Paginado `Award[]` |
| DELETE | `/awards/{awardId}` | propietario, admin | — | `204` (revoca, conserva historial) |

```jsonc
// Badge
{ "id": "uuid", "classId": "uuid", "name": "Guardián de datos", "description": "Detecta fugas de datos",
  "iconKey": "shield", "status": "active", "createdAt": "..." }

// Award
{ "id": "uuid", "badge": { "id": "uuid", "name": "Guardián de datos", "iconKey": "shield" },
  "classId": "uuid", "student": { "id": "uuid", "name": "Ana" }, "awardedBy": "uuid",
  "reason": "Excelente análisis del caso 3", "awardedAt": "...", "revokedAt": null }
```

- Otorgamiento **manual** con motivo. Un alumno solo puede tener una insignia activa de cada tipo (`409 AWARD_EXISTS`). Solo a alumnos con inscripción activa (422 si no).
- El alumno solo ve sus propias insignias activas; `includeRevoked` y `studentId` son para el profesor.
- `iconKey` es un catálogo cerrado: dibuja tú los iconos (por ejemplo, con lucide: `book-open`, `shield`, `star`, `code`, `trophy`).

---

## 16. Matriz normativa (pública)

No requiere sesión ni prerrequisitos académicos. Las fichas provienen del catálogo versionado del backend; están disponibles desde el despliegue, sin carga administrativa.

| Método | Ruta | Respuesta |
|---|---|---|
| GET | `/norms?technicalRole=&projectType=&q=&page=&pageSize=` | Paginado `Norm[]` (solo activas) |
| GET | `/norms/{normId}` | `Norm` |

- `technicalRole`: `backend` · `data_ai` · `architecture` (etiquetas: Backend · Datos e IA · Arquitectura).
- `projectType`: `cloud_microservices` · `monolith` (etiquetas: Nube/microservicios · Monolito).
- Los filtros se combinan con **Y** (intersección). Rol y proyecto deben coincidir en una misma entrada de `scopes`. `q` busca texto literal en título y resumen sin distinguir mayúsculas.
- `page=1`, `pageSize=20` por defecto; máximo 100. Orden estable por UUID ascendente. `total` se calcula después de filtrar y antes de paginar.
- ID inexistente o archivado: 404. Los UUID antiguos de fichas de BD no se trasladan automáticamente: recargar el listado para obtener los del catálogo.
- `scopes` expresa relevancia educativa, no obligaciones legales. El resumen distingue leyes, estándares y recomendaciones. `reviewedAt` indica la revisión editorial, no la fecha de publicación.

```json
{ "id": "uuid", "title": "LFPDPPP", "summary": "Ley Federal de Protección de Datos…",
  "officialUrl": "https://www.diputados.gob.mx/…", "reviewedAt": "2026-11-01T00:00:00.000Z", "status": "active",
  "scopes": [ { "technicalRole": "backend", "projectType": "monolith" } ] }
```

**Sin resultados (`total: 0`) muestra exactamente:** "No se encontraron normativas específicas para esta combinación." (RF-06). Enlaza siempre `officialUrl` (fuente oficial, `target="_blank" rel="noopener noreferrer"`).

---

## 17. Administración

Solo `admin`. Todas las acciones quedan auditadas en el servidor.

### 17.1 Cuentas

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/admin/users?q=&role=&status=` | — | Paginado `User[]` |
| PATCH | `/admin/users/{userId}` | `{ "role"?: "student" \| "teacher" \| "admin", "status"?: "active" \| "suspended" \| "closed" }` | `User` |

- Cambiar rol o estado **cierra todas las sesiones** de esa persona (tendrá que iniciar sesión de nuevo).
- Bloqueos (409): `LAST_ADMIN`, `TEACHER_HAS_ACTIVE_CLASSES`, `STUDENT_HAS_ACTIVE_ENROLLMENTS`.
- `closed` es baja lógica: no borra datos.

### 17.2 Normativas (solo lectura)

Retirar los formularios de alta, edición y archivo. `POST`, `PUT`, `PATCH` y `DELETE` en `/admin/norms` y `/admin/norms/{normId}` están deshabilitados: un administrador autenticado recibe **409 `NORM_CATALOG_READ_ONLY`** con el formato habitual de error. Se mantienen Origin/CSRF, 401 sin sesión y 403 para alumnos o profesores; no hay nuevos permisos de escritura.

Las actualizaciones se realizan en `src/catalog/norms.ts` y se despliegan. Véase [mantenimiento del catálogo](NORMATIVAS.md). Los endpoints públicos y el tipo `Norm` no cambian.

### 17.3 Solicitudes de privacidad

| Método | Ruta | Cuerpo |
|---|---|---|
| GET | `/admin/privacy-requests?status=&type=` | — |
| PATCH | `/admin/privacy-requests/{requestId}` | `{ "status"?: "received" \| "in_review" \| "resolved" \| "rejected", "response"?: "texto" }` |

Al pasar a `resolved`/`rejected` se fija `closedAt` y no se puede reabrir (`409 REQUEST_CLOSED`). Resolver **no borra** datos automáticamente; muestra una nota al admin: "Aplicar el procedimiento de retención aprobado por separado".

### 17.4 Documentos legales vigentes

Consulta pública: `GET /legal-documents`.

### 17.5 Publicar versión legal

`POST /admin/legal-documents`:

```json
{ "type": "privacy", "version": "2.0", "title": "Aviso de Privacidad Integral", "body": "Texto original completo…" }
```

Reemplaza la versión vigente del mismo tipo (la anterior queda en historial). Es inmutable. Tras publicar, los usuarios existentes deberán aceptar la nueva versión (ver [8.3](#83-documentos-legales-y-consentimiento)).

---

## 18. Tipos TypeScript

```ts
export type Role = 'student' | 'teacher' | 'admin';
export type Page<T> = { items: T[]; page: number; pageSize: number; total: number };

export type User = {
  id: string; name: string; email: string; role: Role;
  status: 'active' | 'suspended' | 'closed';
  studentNumber: string | null; institutionDomain: string | null;
  emailVerified: boolean; createdAt: string;
};
export type SessionResponse = { user: User; csrfToken: string; expiresAt: string };

export type LegalDocument = { id: string; type: 'privacy' | 'terms'; version: string; title: string; body: string; isCurrent: boolean; createdAt: string };
export type Preferences = { notifications: boolean; anonymousStatistics: boolean };
export type PrivacyRequestType = 'access' | 'rectification' | 'cancellation' | 'opposition' | 'revocation' | 'portability';
export type PrivacyRequest = {
  id: string; userId: string; type: PrivacyRequestType; description: string;
  status: 'received' | 'in_review' | 'resolved' | 'rejected'; response: string | null; closedAt: string | null; createdAt: string;
};

export type Class = {
  id: string; name: string; description: string; status: 'active' | 'archived';
  teacher: { id: string; name: string }; createdAt: string;
  invitationExpiresAt?: string | null; activeStudents?: number;
};
export type Member = {
  student: { id: string; name: string; email: string; studentNumber: string | null };
  status: 'active' | 'removed'; joinedAt: string; removedAt: string | null;
};
export type Module = { id: string; classId: string; title: string; description: string; position: number; status: 'active' | 'archived' };

export type ContentType = 'lesson' | 'quiz' | 'exercise';
export type Source = { label: string; url: string };
export type Question =
  | { id: string; type: 'single_choice'; prompt: string; points: number; options: { id: string; text: string }[] }
  | { id: string; type: 'privacy_analysis'; prompt: string; points: number; language: 'code' | 'pseudocode'; snippet: string; requireLines: boolean }
  | { id: string; type: 'short_text'; prompt: string; points: number; maxLength: number };
export type AnswerKey =
  | { questionId: string; type: 'single_choice'; correctOptionId: string; explanation: string; source: Source }
  | { questionId: string; type: 'privacy_analysis'; violatesPrivacy: boolean; vulnerableLines: number[]; explanation: string; source: Source }
  | { questionId: string; type: 'short_text'; modelAnswer?: string; explanation: string; source: Source };
export type ContentInput = { type: ContentType; title: string; body: string; sources: Source[]; questions: Question[]; answerKeys: AnswerKey[] };
export type Content = {
  id: string; owner: { id: string; name: string }; type: ContentType; title: string;
  status: 'draft' | 'published' | 'archived'; latestVersionId: string; latestVersion: number; createdAt: string;
};
export type ContentVersion = {
  id: string; contentId: string; type: ContentType; version: number; title: string; body: string;
  sources: Source[]; questions: Question[]; answerKeys: AnswerKey[]; createdAt: string;
};

export type Policy = {
  passingScore: number; maxAttempts: number | null; gradeStrategy: 'best' | 'latest';
  gradingMode: 'automatic' | 'manual'; feedbackRelease: 'after_grading' | 'after_close'; required: boolean;
};
export type Assignment = {
  id: string; classId: string; moduleId: string; contentVersionId: string;
  content: { id: string; type: ContentType; title: string; version: number };
  position: number; status: 'draft' | 'published' | 'archived';
  opensAt: string | null; dueAt: string | null; policy: Policy; createdAt: string;
  window?: 'not_open' | 'open' | 'closed';
  body?: string; sources?: Source[]; questions?: Question[];
  completedAt?: string | null; attemptsUsed?: number; openAttemptId?: string | null;
};

export type Answer =
  | { questionId: string; optionId: string }
  | { questionId: string; violatesPrivacy: boolean; lines?: number[]; justification?: string }
  | { questionId: string; text: string };
export type Feedback = { questionId: string; correct: boolean | null; pointsEarned: number; pointsPossible: number; explanation: string; source: Source };
export type Attempt = {
  id: string; assignmentId: string; classId: string; student: { id: string; name: string };
  number: number; status: 'in_progress' | 'submitted' | 'graded'; revision: number;
  answers?: Answer[]; feedbackReleased: boolean; score: number | null; passed: boolean | null;
  teacherComment: string | null; feedback?: Feedback[]; openReviewRequest: boolean;
  startedAt: string; submittedAt: string | null; gradedAt: string | null;
  gradeHistory?: { id: string; graderId: string | null; score: number; comment: string; createdAt: string }[];
};

export type RoadmapStatus = 'pending' | 'in_progress' | 'submitted' | 'graded' | 'accredited' | 'completed';
export type RoadmapItem = {
  assignmentId: string; moduleId: string; position: number; title: string; type: ContentType;
  required: boolean; archived: boolean; countsTowardProgress: boolean; status: RoadmapStatus;
  score: number | null; passingScore: number | null; attemptsUsed: number; dueAt: string | null; lastActivityAt: string | null;
};
export type Roadmap = {
  classId: string;
  student: { id: string; name: string; studentNumber: string | null; enrollmentStatus: 'active' | 'removed' };
  generatedAt: string; completionPercent: number; accreditationPercent: number; requiredTotal: number;
  modules: { id: string; title: string; position: number; status: 'active' | 'archived'; items: RoadmapItem[] }[];
};

export type IconKey = 'book' | 'shield' | 'star' | 'code' | 'trophy';
export type Badge = { id: string; classId: string; name: string; description: string; iconKey: IconKey; status: 'active' | 'archived'; createdAt: string };
export type Award = {
  id: string; badge: { id: string; name: string; iconKey: IconKey }; classId: string;
  student: { id: string; name: string }; awardedBy: string; reason: string; awardedAt: string; revokedAt: string | null;
};

export type TechnicalRole = 'backend' | 'data_ai' | 'architecture';
export type ProjectType = 'cloud_microservices' | 'monolith';
export type Norm = {
  id: string; title: string; summary: string; officialUrl: string; reviewedAt: string; status: 'active' | 'archived';
  scopes: { technicalRole: TechnicalRole; projectType: ProjectType }[];
};

export type Dashboard = {
  role: Role; activeClasses: number;
  upcoming: { assignmentId: string; classId: string; className: string; title: string; type: ContentType; opensAt: string | null; dueAt: string | null }[];
  recentAwards: { awardId: string; classId: string; badgeName: string; iconKey: IconKey; awardedAt: string }[];
  pendingReviews: { attemptId: string; assignmentId: string; classId: string; title: string; studentName: string; status: string; reviewRequested: boolean; submittedAt: string | null }[];
};
```

---

## 19. Mapa de pantallas → endpoints

| Pantalla | Rol | Endpoints |
|---|---|---|
| **Login** | público | `POST /auth/login`, `POST /auth/resend-verification` |
| **Registro** | público | `GET /legal-documents`, `POST /auth/register` |
| **Verificar correo** (`/verificar-correo`) | público | `POST /auth/verify-email` |
| **Olvidé / restablecer contraseña** (`/restablecer`) | público | `POST /auth/forgot-password`, `POST /auth/reset-password` |
| **Normativas** | público | `GET /norms`, `GET /norms/{id}` |
| **Inicio** | todos | `GET /dashboard` |
| **Mis clases** | todos | `GET /classes`, `POST /classes` (profesor), `POST /classes/join` (alumno) |
| **Clase: temario** | todos | `GET /classes/{id}`, `GET /classes/{id}/modules`, `GET /classes/{id}/assignments` |
| **Clase: alumnos** | profesor | `GET/POST /classes/{id}/members`, `DELETE /classes/{id}/members/{sid}`, `POST /classes/{id}/invitation` |
| **Clase: ajustes** | profesor | `PATCH /classes/{id}`, `POST/PATCH /classes/{id}/modules…` |
| **Biblioteca** | profesor | `GET/POST /contents`, `GET /contents/{id}`, `GET/POST /contents/{id}/versions`, `PATCH /contents/{id}` |
| **Asignar actividad** | profesor | `GET /contents?status=published`, `POST /classes/{id}/assignments`, `PATCH /assignments/{id}` |
| **Actividad (alumno)** | alumno | `GET /assignments/{id}`, `POST /assignments/{id}/completion`, `POST /assignments/{id}/attempts`, `GET /assignments/{id}/attempts` |
| **Resolver intento** | alumno | `GET /attempts/{id}`, `PUT /attempts/{id}/answers`, `POST /attempts/{id}/submit` |
| **Resultado** | alumno | `GET /attempts/{id}`, `POST /attempts/{id}/review-request` |
| **Bandeja de revisión** | profesor | `GET /assignments/{id}/attempts?status=submitted`, `GET /attempts/{id}`, `PUT /attempts/{id}/grade` |
| **Mi progreso / roadmap** | alumno | `GET /classes/{id}/progress/{miId}`, PDF |
| **Progreso del grupo** | profesor | `GET /classes/{id}/progress`, `GET /classes/{id}/progress/{sid}`, PDF |
| **Insignias** | todos | `GET /classes/{id}/badges`, `GET /classes/{id}/awards`; profesor: `POST …/badges`, `POST /badges/{id}/awards`, `DELETE /awards/{id}`, `DELETE /badges/{id}` |
| **Perfil** | todos | `GET/PATCH /me`, `POST /me/change-password` |
| **Privacidad** | todos | `GET/PUT /me/preferences`, `GET/POST /me/consents`, `GET/POST /me/privacy-requests` |
| **Admin: usuarios** | admin | `GET /admin/users`, `PATCH /admin/users/{id}` |
| **Normativas: solo lectura** | pública | `GET /norms`, `GET /norms/{id}`; retirar formularios administrativos |
| **Admin: legal** | admin | `POST /admin/legal-documents` |
| **Admin: solicitudes ARCO** | admin | `GET /admin/privacy-requests`, `PATCH /admin/privacy-requests/{id}` |

---

## 20. Lista de verificación antes de entregar

- [ ] El frontend llama a `/api/v1/...` con rutas relativas y existe el proxy de desarrollo.
- [ ] `APP_ORIGIN` del backend coincide **exactamente** con el origen del frontend.
- [ ] Al arrancar, la app llama `GET /auth/session` y guarda `csrfToken` en memoria (no en `localStorage`).
- [ ] Toda petición `POST/PUT/PATCH/DELETE` lleva `X-CSRF-Token`; los `POST` sin datos envían `{}`.
- [ ] Un 401 en cualquier lugar lleva al login; `CSRF_INVALID` refresca el token y reintenta una vez.
- [ ] Existen las rutas `/verificar-correo` y `/restablecer` que leen el token de `location.hash`.
- [ ] El registro muestra el aviso, las casillas obligatorias desmarcadas y las opcionales desmarcadas.
- [ ] Los errores 422 marcan el campo correcto usando `details[].field`.
- [ ] El editor de intentos usa `revision`, guarda en serie y maneja `REVISION_MISMATCH`.
- [ ] Iniciar y enviar intentos usan `Idempotency-Key`.
- [ ] `ATTEMPT_OPEN` lleva a "Continuar intento" con el id de `details[0].issue`.
- [ ] La nota se oculta cuando `feedbackReleased` es `false` y se explica por qué.
- [ ] El mensaje RF-03 ("Debe seleccionar una postura para continuar.") y el RF-06 ("No se encontraron normativas específicas para esta combinación.") se muestran literalmente.
- [ ] Las fechas se muestran en `America/Mexico_City`.
- [ ] El PDF se llama "Reporte de avance" y nunca "constancia" o "certificado".
- [ ] Los alumnos nunca ven `answerKeys` (el backend no las envía; no intentes pedirlas).
- [ ] Los 429 muestran el tiempo de espera de `Retry-After`.
- [ ] La UI de profesor deshabilita política y fechas cuando la actividad ya tiene trabajo (`POLICY_FROZEN`).
