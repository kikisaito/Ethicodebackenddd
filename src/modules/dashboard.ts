import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../context.js';
import { iso } from '../lib/util.js';

export default async function dashboardRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  app.get('/dashboard', async (req) => {
    const u = requireAuth(req);

    if (u.role === 'student') {
      const [upcoming, awards, classes] = await Promise.all([
        // Próximas actividades abiertas no terminadas, por fecha de cierre más cercana.
        ctx.db.query(
          `SELECT a.id, a.class_id, a.due_at, a.opens_at, c.type, cv.title, cl.name AS class_name
             FROM assignment a
             JOIN enrollment e ON e.class_id = a.class_id AND e.student_id = $1 AND e.status = 'active'
             JOIN classroom cl ON cl.id = a.class_id AND cl.status = 'active'
             JOIN content_version cv ON cv.id = a.content_version_id JOIN content c ON c.id = cv.content_id
            WHERE a.status = 'published' AND (a.opens_at IS NULL OR a.opens_at <= now()) AND (a.due_at IS NULL OR a.due_at > now())
              AND NOT EXISTS (SELECT 1 FROM lesson_completion lc WHERE lc.assignment_id = a.id AND lc.student_id = $1)
              AND NOT EXISTS (SELECT 1 FROM attempt t WHERE t.assignment_id = a.id AND t.student_id = $1 AND t.status <> 'in_progress')
            ORDER BY a.due_at ASC NULLS LAST, a.id LIMIT 5`,
          [u.id],
        ),
        ctx.db.query(
          `SELECT w.id, w.class_id, w.awarded_at, b.name, b.icon_key
             FROM badge_award w JOIN badge b ON b.id = w.badge_id
             JOIN enrollment e ON e.class_id = w.class_id AND e.student_id = w.student_id AND e.status = 'active'
            WHERE w.student_id = $1 AND w.revoked_at IS NULL ORDER BY w.awarded_at DESC, w.id LIMIT 5`,
          [u.id],
        ),
        ctx.db.one(`SELECT count(*) AS n FROM enrollment WHERE student_id = $1 AND status = 'active'`, [u.id]),
      ]);
      return {
        role: u.role,
        activeClasses: classes.n,
        upcoming: upcoming.map(mapUpcoming),
        recentAwards: awards.map(mapAward),
        pendingReviews: [],
      };
    }

    // Profesor y admin: solo clases propias.
    const [upcoming, pending, awards, classes] = await Promise.all([
      ctx.db.query(
        `SELECT a.id, a.class_id, a.due_at, a.opens_at, c.type, cv.title, cl.name AS class_name
           FROM assignment a JOIN classroom cl ON cl.id = a.class_id AND cl.teacher_id = $1 AND cl.status = 'active'
           JOIN content_version cv ON cv.id = a.content_version_id JOIN content c ON c.id = cv.content_id
          WHERE a.status = 'published' AND a.due_at > now()
          ORDER BY a.due_at ASC, a.id LIMIT 5`,
        [u.id],
      ),
      // Entregas más antiguas pendientes de calificar, más solicitudes de revisión abiertas.
      ctx.db.query(
        `SELECT t.id, t.assignment_id, t.class_id, t.submitted_at, t.status, u.name AS student_name, cv.title,
                EXISTS (SELECT 1 FROM review_request r WHERE r.attempt_id = t.id AND r.resolved_at IS NULL) AS review_requested
           FROM attempt t
           JOIN classroom cl ON cl.id = t.class_id AND cl.teacher_id = $1
           JOIN app_user u ON u.id = t.student_id
           JOIN assignment a ON a.id = t.assignment_id JOIN content_version cv ON cv.id = a.content_version_id
          WHERE t.status = 'submitted'
             OR EXISTS (SELECT 1 FROM review_request r WHERE r.attempt_id = t.id AND r.resolved_at IS NULL)
          ORDER BY t.submitted_at ASC, t.id LIMIT 5`,
        [u.id],
      ),
      ctx.db.query(
        `SELECT w.id, w.class_id, w.awarded_at, b.name, b.icon_key
           FROM badge_award w JOIN badge b ON b.id = w.badge_id JOIN classroom cl ON cl.id = w.class_id AND cl.teacher_id = $1
          WHERE w.revoked_at IS NULL ORDER BY w.awarded_at DESC, w.id LIMIT 5`,
        [u.id],
      ),
      ctx.db.one(`SELECT count(*) AS n FROM classroom WHERE teacher_id = $1 AND status = 'active'`, [u.id]),
    ]);
    return {
      role: u.role,
      activeClasses: classes.n,
      upcoming: upcoming.map(mapUpcoming),
      recentAwards: awards.map(mapAward),
      pendingReviews: pending.map((p) => ({
        attemptId: p.id,
        assignmentId: p.assignment_id,
        classId: p.class_id,
        title: p.title,
        studentName: p.student_name,
        status: p.status,
        reviewRequested: p.review_requested,
        submittedAt: iso(p.submitted_at),
      })),
    };
  });
}

function mapUpcoming(a: any) {
  return { assignmentId: a.id, classId: a.class_id, className: a.class_name, title: a.title, type: a.type, opensAt: iso(a.opens_at), dueAt: iso(a.due_at) };
}

function mapAward(w: any) {
  return { awardId: w.id, classId: w.class_id, badgeName: w.name, iconKey: w.icon_key, awardedAt: iso(w.awarded_at) };
}
