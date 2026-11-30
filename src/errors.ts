export type ErrorDetail = { field?: string; issue: string };

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: ErrorDetail[] = [],
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const badRequest = (message = 'El cuerpo de la solicitud no es JSON válido.') =>
  new AppError(400, 'BAD_REQUEST', message);

export const unauthorized = (message = 'Se requiere iniciar sesión.') => new AppError(401, 'UNAUTHENTICATED', message);

export const forbidden = (message = 'No tiene permiso para realizar esta acción.', code = 'FORBIDDEN') =>
  new AppError(403, code, message);

/** Recurso inexistente o fuera del alcance del usuario: nunca revelar cuál de los dos. */
export const notFound = (message = 'Recurso no encontrado.') => new AppError(404, 'NOT_FOUND', message);

export const conflict = (code: string, message: string, details: ErrorDetail[] = []) =>
  new AppError(409, code, message, details);

export const unprocessable = (message: string, details: ErrorDetail[] = [], code = 'VALIDATION_ERROR') =>
  new AppError(422, code, message, details);

export const tooManyRequests = (retryAfterSeconds: number) =>
  new AppError(429, 'RATE_LIMITED', 'Demasiadas solicitudes. Intente más tarde.', [], {
    'Retry-After': String(Math.max(1, Math.ceil(retryAfterSeconds))),
  });
