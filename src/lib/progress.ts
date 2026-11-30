import type { DbLike } from '../db.js';
import { effectiveAttempt } from './grading.js';
import { iso, round2 } from './util.js';

export type RoadmapStatus = 'pending' | 'in_progress' | 'submitted' | 'graded' | 'accredited' | 'completed';

type ClassData = {
  modules: any[];
  assignments: any[];
  attemptsByStudent: Map<string, any[]>;
  completionsByStudent: Map<string, Map<string, Date>>;
};

/** Carga en bloque los datos de progreso de una clase (para uno o varios alumnos). */
export async function loadClassData(db: DbLike, classId: string, studentIds: string[]): Promise<ClassData> {
  const [modules, assignments, attempts, completions] = await Promise.all([
    db.query(`SELECT id, title, position, status FROM module WHERE class_id = $1 ORDER BY position, id`, [classId]),
    db.query(
      `SELECT a.id, a.module_id, a.position, a.status, a.opens_at, a.due_at, a.passing_score, a.grade_strategy,
              a.feedback_release, a.required, c.type, cv.title
         FROM assignment a JOIN content_version cv ON cv.id = a.content_version_id JOIN content c ON c.id = cv.content_id
        WHERE a.class_id = $1 AND a.status IN ('published','archived')
        ORDER BY a.position, a.id`,
      [classId],
    ),
    db.query(
      `SELECT id, assignment_id, student_id, number, status, score, submitted_at, graded_at
         FROM attempt WHERE class_id = $1 AND student_id = ANY($2::uuid[]) ORDER BY number`,
      [classId, studentIds],
    ),
    db.query(
      `SELECT assignment_id, student_id, completed_at FROM lesson_completion WHERE class_id = $1 AND student_id = ANY($2::uuid[])`,
      [classId, studentIds],
    ),
  ]);
  const attemptsByStudent = new Map<string, any[]>();
  for (const at of attempts) {
    const l = attemptsByStudent.get(at.student_id) ?? [];
    l.push(at);
    attemptsByStudent.set(at.student_id, l);
  }
  const completionsByStudent = new Map<string, Map<string, Date>>();
  for (const c of completions) {
    const m = completionsByStudent.get(c.student_id) ?? new Map();
    m.set(c.assignment_id, c.completed_at);
    completionsByStudent.set(c.student_id, m);
  }
  return { modules, assignments, attemptsByStudent, completionsByStudent };
}

/**
 * Roadmap calculado (no persistido). Para la vista del alumno solo cuentan las notas liberadas.
 * completionPercent: lecciones completadas + evaluaciones enviadas / publicadas obligatorias.
 * accreditationPercent: lecciones completadas + evaluaciones aprobadas / mismo total.
 */
export function computeRoadmap(data: ClassData, studentId: string, opts: { onlyReleased: boolean }, now = new Date()) {
  const attempts = data.attemptsByStudent.get(studentId) ?? [];
  const completions = data.completionsByStudent.get(studentId) ?? new Map<string, Date>();
  let denominator = 0;
  let completed = 0;
  let accredited = 0;

  const items = data.assignments
    .map((a) => {
      const mine = attempts.filter((t) => t.assignment_id === a.id);
      // Archivadas solo se muestran si son históricas (hubo interacción).
      if (a.status === 'archived' && !mine.length && !completions.has(a.id)) return null;
      let status: RoadmapStatus = 'pending';
      let score: number | null = null;
      let lastActivityAt: Date | null = null;
      if (a.type === 'lesson') {
        const done = completions.get(a.id);
        if (done) {
          status = 'completed';
          lastActivityAt = done;
        }
      } else {
        const eff = effectiveAttempt(mine, a, { onlyReleased: opts.onlyReleased }, now);
        if (eff) {
          score = eff.score;
          status = (eff.score ?? 0) >= a.passing_score ? 'accredited' : 'graded';
          lastActivityAt = eff.graded_at;
        } else if (mine.some((t) => t.status !== 'in_progress')) {
          status = 'submitted';
          lastActivityAt = mine.filter((t) => t.submitted_at).at(-1)?.submitted_at ?? null;
        } else if (mine.some((t) => t.status === 'in_progress')) {
          status = 'in_progress';
        }
      }
      const counts = a.status === 'published' && a.required;
      if (counts) {
        denominator++;
        if (status === 'completed' || status === 'submitted' || status === 'graded' || status === 'accredited') completed++;
        if (status === 'completed' || status === 'accredited') accredited++;
      }
      return {
        assignmentId: a.id,
        moduleId: a.module_id,
        position: a.position,
        title: a.title,
        type: a.type,
        required: a.required,
        archived: a.status === 'archived',
        countsTowardProgress: counts,
        status,
        score,
        passingScore: a.type === 'lesson' ? null : a.passing_score,
        attemptsUsed: mine.length,
        dueAt: iso(a.due_at),
        lastActivityAt: iso(lastActivityAt),
        _submitted: mine.filter((t) => t.status !== 'in_progress'),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const modules = data.modules
    .map((m) => ({
      id: m.id,
      title: m.title,
      position: m.position,
      status: m.status,
      items: items.filter((i) => i.moduleId === m.id).map(({ _submitted, ...rest }) => rest),
    }))
    .filter((m) => m.status === 'active' || m.items.length > 0);

  return {
    completionPercent: denominator ? round2((100 * completed) / denominator) : 0,
    accreditationPercent: denominator ? round2((100 * accredited) / denominator) : 0,
    requiredTotal: denominator,
    modules,
    /** Uso interno (PDF). */
    flatItems: items,
  };
}
