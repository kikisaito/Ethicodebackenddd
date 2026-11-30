import type { FastifyRequest } from 'fastify';
import { audit, type AuthUser } from '../context.js';
import type { DbLike } from '../db.js';
import { conflict, notFound } from '../errors.js';

export type ClassAccess = {
  cls: any;
  isOwner: boolean;
  isAdmin: boolean;
  /** Estado de inscripción del usuario, si es estudiante. */
  enrollment: 'active' | 'removed' | null;
  /** Puede gestionar la clase (propietario o admin). */
  canManage: boolean;
};

/**
 * Resuelve la relación usuario↔clase. Un UUID conocido no concede acceso:
 * cualquier recurso fuera de alcance responde 404.
 *  - 'member': inscripción activa, propietario o admin.
 *  - 'manage': propietario o admin.
 */
export async function classAccess(
  db: DbLike,
  req: FastifyRequest,
  user: AuthUser,
  classId: string,
  mode: 'member' | 'manage',
  opts: { lock?: boolean } = {},
): Promise<ClassAccess> {
  const cls = await db.one(
    `SELECT c.*, u.name AS teacher_name,
            (SELECT e.status FROM enrollment e WHERE e.class_id = c.id AND e.student_id = $2) AS enrollment_status
       FROM classroom c JOIN app_user u ON u.id = c.teacher_id
      WHERE c.id = $1 ${opts.lock ? 'FOR UPDATE OF c' : ''}`,
    [classId, user.id],
  );
  if (!cls) throw notFound();
  const isOwner = cls.teacher_id === user.id;
  const isAdmin = user.role === 'admin';
  const enrollment = user.role === 'student' ? (cls.enrollment_status ?? null) : null;
  const canManage = isOwner || isAdmin;
  const allowed = mode === 'manage' ? canManage : canManage || enrollment === 'active';
  if (!allowed) throw notFound();
  if (isAdmin && !isOwner) await audit(db, req, `admin_${req.method.toLowerCase()}`, 'classroom', classId);
  return { cls, isOwner, isAdmin, enrollment, canManage };
}

/** Clase archivada es de solo lectura. */
export function assertClassActive(cls: { status: string }) {
  if (cls.status !== 'active') throw conflict('CLASS_ARCHIVED', 'La clase está archivada y es de solo lectura.');
}

/** Resuelve la actividad y su clase; aplica el mismo criterio de alcance. */
export async function assignmentAccess(
  db: DbLike,
  req: FastifyRequest,
  user: AuthUser,
  assignmentId: string,
  mode: 'member' | 'manage',
  opts: { lock?: boolean } = {},
) {
  const a = await db.one(
    `SELECT a.*, c.type AS content_type, cv.title AS content_title, cv.version AS content_version, cv.content_id
       FROM assignment a
       JOIN content_version cv ON cv.id = a.content_version_id
       JOIN content c ON c.id = cv.content_id
      WHERE a.id = $1 ${opts.lock ? 'FOR UPDATE OF a' : ''}`,
    [assignmentId],
  );
  if (!a) throw notFound();
  const access = await classAccess(db, req, user, a.class_id, mode);
  // Estudiantes solo ven actividades publicadas.
  if (!access.canManage && a.status !== 'published') throw notFound();
  return { a, ...access };
}
