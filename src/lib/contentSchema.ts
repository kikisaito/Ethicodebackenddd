import { z } from 'zod';
import { unprocessable, type ErrorDetail } from '../errors.js';
import { httpsUrl, nonEmpty } from './validation.js';

/** Identificador corto, único dentro de la versión (p. ej. "q1", "opt-a"). */
const localId = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'Identificador local inválido');

export const Source = z.strictObject({ label: nonEmpty(300), url: httpsUrl });

const Option = z.strictObject({ id: localId, text: nonEmpty(1000) });

const SingleChoiceQ = z.strictObject({
  id: localId,
  type: z.literal('single_choice'),
  prompt: nonEmpty(4000),
  points: z.number().positive().max(100),
  options: z.array(Option).min(2).max(8),
});
const PrivacyAnalysisQ = z.strictObject({
  id: localId,
  type: z.literal('privacy_analysis'),
  prompt: nonEmpty(4000),
  points: z.number().positive().max(100),
  /** El fragmento nunca se ejecuta: solo se muestra. */
  language: z.enum(['code', 'pseudocode']),
  snippet: z.string().min(1).max(20000),
  /** Si true, el alumno debe señalar las líneas vulnerables. */
  requireLines: z.boolean(),
});
const ShortTextQ = z.strictObject({
  id: localId,
  type: z.literal('short_text'),
  prompt: nonEmpty(4000),
  points: z.number().positive().max(100),
  maxLength: z.number().int().min(1).max(10000).default(2000),
});
export const Question = z.discriminatedUnion('type', [SingleChoiceQ, PrivacyAnalysisQ, ShortTextQ]);
export type QuestionT = z.infer<typeof Question>;

const KeyBase = { questionId: localId, explanation: nonEmpty(4000), source: Source };
const SingleChoiceKey = z.strictObject({ ...KeyBase, type: z.literal('single_choice'), correctOptionId: localId });
const PrivacyKey = z.strictObject({
  ...KeyBase,
  type: z.literal('privacy_analysis'),
  violatesPrivacy: z.boolean(),
  vulnerableLines: z.array(z.number().int().min(1)).max(500).default([]),
});
const ShortTextKey = z.strictObject({ ...KeyBase, type: z.literal('short_text'), modelAnswer: z.string().max(4000).optional() });
export const AnswerKey = z.discriminatedUnion('type', [SingleChoiceKey, PrivacyKey, ShortTextKey]);
export type AnswerKeyT = z.infer<typeof AnswerKey>;

export const ContentType = z.enum(['lesson', 'quiz', 'exercise']);

export const ContentBody = {
  title: nonEmpty(200),
  body: z.string().trim().min(1).max(100000),
  /** RN-02: al menos una fuente oficial. */
  sources: z.array(Source).min(1, 'Incluya al menos una fuente oficial').max(20),
  questions: z.array(Question).max(50).default([]),
  answerKeys: z.array(AnswerKey).max(50).default([]),
};

export const ContentInput = z.strictObject({ type: ContentType, ...ContentBody });
export const VersionInput = z.strictObject({ type: ContentType.optional(), ...ContentBody });

/** Reglas estructurales que dependen de varios campos; se aplican también a borradores. */
export function validateStructure(type: z.infer<typeof ContentType>, questions: QuestionT[], keys: AnswerKeyT[]) {
  const d: ErrorDetail[] = [];
  if (type === 'lesson') {
    if (questions.length || keys.length) d.push({ field: 'questions', issue: 'Las lecciones no llevan preguntas' });
  } else if (type === 'quiz') {
    if (questions.length < 3 || questions.length > 5) d.push({ field: 'questions', issue: 'Un cuestionario requiere entre 3 y 5 preguntas' });
  } else if (type === 'exercise') {
    if (!questions.some((q) => q.type === 'privacy_analysis')) {
      d.push({ field: 'questions', issue: 'Un ejercicio requiere al menos una pregunta de análisis de privacidad' });
    }
  }

  const qIds = new Set<string>();
  questions.forEach((q, i) => {
    if (qIds.has(q.id)) d.push({ field: `questions.${i}.id`, issue: 'ID de pregunta duplicado' });
    qIds.add(q.id);
    if (q.type === 'single_choice') {
      const oIds = new Set<string>();
      q.options.forEach((o, j) => {
        if (oIds.has(o.id)) d.push({ field: `questions.${i}.options.${j}.id`, issue: 'ID de opción duplicado' });
        oIds.add(o.id);
      });
    }
  });

  const byQ = new Map(questions.map((q) => [q.id, q]));
  const keyed = new Set<string>();
  keys.forEach((k, i) => {
    const q = byQ.get(k.questionId);
    if (!q) return d.push({ field: `answerKeys.${i}.questionId`, issue: 'Referencia a pregunta inexistente' });
    if (keyed.has(k.questionId)) return d.push({ field: `answerKeys.${i}.questionId`, issue: 'Pregunta con más de una clave' });
    keyed.add(k.questionId);
    if (k.type !== q.type) return d.push({ field: `answerKeys.${i}.type`, issue: 'El tipo no coincide con la pregunta' });
    if (k.type === 'single_choice' && q.type === 'single_choice' && !q.options.some((o) => o.id === k.correctOptionId)) {
      d.push({ field: `answerKeys.${i}.correctOptionId`, issue: 'Opción inexistente' });
    }
    if (k.type === 'privacy_analysis' && q.type === 'privacy_analysis') {
      const lines = q.snippet.split('\n').length;
      if (q.requireLines && k.violatesPrivacy && k.vulnerableLines.length === 0) {
        d.push({ field: `answerKeys.${i}.vulnerableLines`, issue: 'Indique las líneas vulnerables' });
      }
      if (k.vulnerableLines.some((l) => l > lines)) d.push({ field: `answerKeys.${i}.vulnerableLines`, issue: 'Línea fuera del fragmento' });
      if (new Set(k.vulnerableLines).size !== k.vulnerableLines.length) {
        d.push({ field: `answerKeys.${i}.vulnerableLines`, issue: 'Líneas repetidas' });
      }
    }
  });
  questions.forEach((q, i) => {
    if (!keyed.has(q.id)) d.push({ field: `questions.${i}`, issue: 'Falta la clave de respuesta' });
  });

  if (d.length) throw unprocessable(`Estructura de contenido inválida: ${d[0]!.issue}.`, d);
}

// ---------------------------------------------------------------- respuestas del alumno
export const Answer = z.union([
  z.strictObject({ questionId: localId, optionId: localId }),
  z.strictObject({
    questionId: localId,
    violatesPrivacy: z.boolean(),
    lines: z.array(z.number().int().min(1)).max(500).optional(),
    justification: z.string().max(4000).optional(),
  }),
  z.strictObject({ questionId: localId, text: z.string().max(10000) }),
]);
export type AnswerT = z.infer<typeof Answer>;

/** Verifica que preguntas, opciones y líneas pertenezcan a la versión asignada. */
export function validateAnswers(questions: QuestionT[], answers: AnswerT[]) {
  const d: ErrorDetail[] = [];
  const byQ = new Map(questions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  answers.forEach((a, i) => {
    const q = byQ.get(a.questionId);
    if (!q) return d.push({ field: `answers.${i}.questionId`, issue: 'Pregunta inexistente en la versión asignada' });
    if (seen.has(a.questionId)) return d.push({ field: `answers.${i}.questionId`, issue: 'Respuesta duplicada' });
    seen.add(a.questionId);
    if (q.type === 'single_choice') {
      if (!('optionId' in a)) return d.push({ field: `answers.${i}`, issue: 'Se esperaba optionId' });
      if (!q.options.some((o) => o.id === a.optionId)) d.push({ field: `answers.${i}.optionId`, issue: 'Opción inexistente' });
    } else if (q.type === 'privacy_analysis') {
      if (!('violatesPrivacy' in a)) return d.push({ field: `answers.${i}`, issue: 'Debe seleccionar una postura para continuar.' });
      const max = q.snippet.split('\n').length;
      if (a.lines?.some((l) => l > max)) d.push({ field: `answers.${i}.lines`, issue: 'Línea fuera del fragmento' });
      if (a.lines && new Set(a.lines).size !== a.lines.length) d.push({ field: `answers.${i}.lines`, issue: 'Líneas repetidas' });
    } else if (q.type === 'short_text') {
      if (!('text' in a)) return d.push({ field: `answers.${i}`, issue: 'Se esperaba text' });
      if (a.text.length > q.maxLength) d.push({ field: `answers.${i}.text`, issue: `Máximo ${q.maxLength} caracteres` });
    }
  });
  if (d.length) throw unprocessable(d[0]!.issue, d);
}

/** Proyección pública de preguntas: idéntica a QuestionPublic (sin claves). */
export function publicQuestions(questions: QuestionT[]) {
  return questions;
}
