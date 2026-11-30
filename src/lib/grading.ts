import type { AnswerKeyT, AnswerT, QuestionT } from './contentSchema.js';
import { round2 } from './util.js';

export type FeedbackItem = {
  questionId: string;
  correct: boolean | null;
  pointsEarned: number;
  pointsPossible: number;
  explanation: string;
  source: { label: string; url: string };
};

export function requiresManual(questions: QuestionT[]): boolean {
  return questions.some((q) => q.type === 'short_text');
}

/** Preguntas sin responder (todas son obligatorias para enviar). */
export function unansweredQuestions(questions: QuestionT[], answers: AnswerT[]): QuestionT[] {
  const answered = new Set(answers.map((a) => a.questionId));
  return questions.filter((q) => !answered.has(q.id));
}

/**
 * Corrección automática: cada criterio cumple todos sus componentes o vale cero.
 * Sin puntos negativos. Puntaje = 100 · ganados / posibles, dos decimales.
 */
export function autoGrade(questions: QuestionT[], keys: AnswerKeyT[], answers: AnswerT[]) {
  const keyByQ = new Map(keys.map((k) => [k.questionId, k]));
  const ansByQ = new Map(answers.map((a) => [a.questionId, a]));
  let earned = 0;
  let possible = 0;
  const feedback: FeedbackItem[] = questions.map((q) => {
    const k = keyByQ.get(q.id)!;
    const a = ansByQ.get(q.id);
    possible += q.points;
    let correct = false;
    if (q.type === 'single_choice' && k.type === 'single_choice' && a && 'optionId' in a) {
      correct = a.optionId === k.correctOptionId;
    } else if (q.type === 'privacy_analysis' && k.type === 'privacy_analysis' && a && 'violatesPrivacy' in a) {
      correct = a.violatesPrivacy === k.violatesPrivacy;
      if (correct && q.requireLines) correct = sameSet(a.lines ?? [], k.vulnerableLines);
    }
    const pts = correct ? q.points : 0;
    earned += pts;
    return { questionId: q.id, correct, pointsEarned: pts, pointsPossible: q.points, explanation: k.explanation, source: k.source };
  });
  const score = possible > 0 ? round2((100 * earned) / possible) : 0;
  return { score, feedback };
}

function sameSet(a: number[], b: number[]) {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

/** Feedback base para corrección manual: explicaciones y fuentes, sin juicio automático. */
export function manualFeedbackTemplate(questions: QuestionT[], keys: AnswerKeyT[]): FeedbackItem[] {
  const keyByQ = new Map(keys.map((k) => [k.questionId, k]));
  return questions.map((q) => {
    const k = keyByQ.get(q.id)!;
    return { questionId: q.id, correct: null, pointsEarned: 0, pointsPossible: q.points, explanation: k.explanation, source: k.source };
  });
}

export type AttemptLike = { number: number; status: string; score: number | null; submitted_at: Date | null; graded_at: Date | null };
export type PolicyLike = { grade_strategy: 'best' | 'latest'; feedback_release: 'after_grading' | 'after_close'; due_at: Date | null };

export function isReleased(attempt: { status: string }, policy: PolicyLike, now = new Date()): boolean {
  if (attempt.status !== 'graded') return false;
  if (policy.feedback_release === 'after_grading') return true;
  return !!policy.due_at && now >= new Date(policy.due_at);
}

/** Resultado efectivo según best/latest entre intentos calificados (y liberados, si es vista de alumno). */
export function effectiveAttempt<T extends AttemptLike>(attempts: T[], policy: PolicyLike, opts: { onlyReleased: boolean }, now = new Date()) {
  const graded = attempts.filter((a) => a.status === 'graded' && (!opts.onlyReleased || isReleased(a, policy, now)));
  if (!graded.length) return null;
  if (policy.grade_strategy === 'latest') return graded.reduce((x, y) => (y.number > x.number ? y : x));
  return graded.reduce((x, y) => ((y.score ?? 0) > (x.score ?? 0) || ((y.score ?? 0) === (x.score ?? 0) && y.number > x.number) ? y : x));
}
