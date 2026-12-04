import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client, createUserDirect, setup, type Env } from './helpers.js';
let env: Env;
let student: Client;
let quizAssignmentId: string;
beforeAll(async () => {
  env = await setup();
  const password = 'regression-password-123';
  const teacherId = await createUserDirect(env.db, { email: 'teacher@submit.test', name: 'Teacher', role: 'teacher', password });
  const studentId = await createUserDirect(env.db, { email: 'student@submit.test', name: 'Student', role: 'student', password });
  student = await new Client(env.app).login('student@submit.test', password);
  const cls = await env.db.one("INSERT INTO classroom (teacher_id, name) VALUES ($1, 'Submit regression') RETURNING id", [teacherId]);
  await env.db.query('INSERT INTO enrollment (class_id, student_id) VALUES ($1, $2)', [cls.id, studentId]);
  const module = await env.db.one("INSERT INTO module (class_id, title, position) VALUES ($1, 'Quiz', 1) RETURNING id", [cls.id]);
  const content = await env.db.one("INSERT INTO content (owner_id, type, title, title_key, status) VALUES ($1, 'quiz', 'Quiz', 'quiz', 'published') RETURNING id", [teacherId]);
  const source = { label: 'Reference', url: 'https://example.com' };
  const questions = ['q1', 'q2', 'q3'].map((id) => ({ id, type: 'single_choice', prompt: id, points: 1, options: [{ id: 'a', text: 'Yes' }, { id: 'b', text: 'No' }] }));
  const keys = questions.map((q) => ({ questionId: q.id, type: q.type, correctOptionId: 'a', explanation: 'Correct', source }));
  const version = await env.db.one("INSERT INTO content_version (content_id, version, title, body, questions, answer_keys) VALUES ($1, 1, 'Quiz', 'Answer', $2, $3) RETURNING id", [content.id, JSON.stringify(questions), JSON.stringify(keys)]);
  const assignment = await env.db.one("INSERT INTO assignment (class_id, module_id, content_version_id, position, status, passing_score, grade_strategy, grading_mode, feedback_release, required) VALUES ($1, $2, $3, 1, 'published', 70, 'best', 'automatic', 'after_grading', true) RETURNING id", [cls.id, module.id, version.id]);
  quizAssignmentId = assignment.id;
}, 60_000);
afterAll(async () => { await env?.close(); });
  it('submit de actividad crea un intento con fechas válidas y permite repetir la clave', async () => {
    const body = { answers: ['q1', 'q2', 'q3'].map((questionId) => ({ questionId, optionId: 'a' })) };
    const headers = { 'idempotency-key': randomUUID() };
    try {
      const first = await student.post(`/activities/${quizAssignmentId}/submit`, body, headers);
      expect(first.statusCode, first.body).toBe(201);
      expect(Number(first.json().score)).toBe(100);
      const row = await env.db.one('SELECT * FROM attempt WHERE id = $1', [first.json().id]);
      expect(row.status).toBe('graded');
      expect(row.submitted_at).not.toBeNull();
      expect(row.graded_at).not.toBeNull();
      const replay = await student.post(`/activities/${quizAssignmentId}/submit`, body, headers);
      expect(replay.statusCode).toBe(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      expect(replay.json()).toEqual(first.json());
      const count = await env.db.one('SELECT count(*) AS c FROM attempt WHERE assignment_id = $1 AND student_id = $2', [quizAssignmentId, student.user.id]);
      expect(Number(count.c)).toBe(1);
    } finally {
      await env.db.query('DELETE FROM idempotency_record WHERE user_id = $1 AND key = $2', [student.user.id, headers['idempotency-key']]);
      await env.db.query('DELETE FROM attempt WHERE assignment_id = $1 AND student_id = $2', [quizAssignmentId, student.user.id]);
    }
  });
