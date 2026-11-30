import type { FastifyInstance } from 'fastify';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import { APP_TIMEZONE } from '../config.js';
import { requireAuth } from '../context.js';
import { notFound } from '../errors.js';
import { classAccess } from '../lib/access.js';
import { computeRoadmap, loadClassData } from '../lib/progress.js';
import { isReleased } from '../lib/grading.js';
import { idParams, pagination, parse } from '../lib/validation.js';
import { offset, pageOf } from '../lib/util.js';

const GroupQuery = z.strictObject({ ...pagination, status: z.enum(['active', 'removed']).optional() });

const STATUS_LABEL: Record<string, string> = {
  pending: 'Pendiente',
  in_progress: 'En curso',
  submitted: 'Entregado · pendiente de calificar',
  graded: 'Calificado · no acreditado',
  accredited: 'Acreditado',
  completed: 'Completado',
};

function fmtDate(d: Date | string | null) {
  if (!d) return '—';
  return new Intl.DateTimeFormat('es-MX', { timeZone: APP_TIMEZONE, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(d));
}

export default async function progressRoutes(app: FastifyInstance) {
  const ctx = app.ctx;

  /** Titular inscrito, propietario o admin. Resuelve también que el alumno pertenezca a la clase. */
  async function resolve(req: any, classId: string, studentId: string) {
    const u = requireAuth(req);
    const acc = await classAccess(ctx.db, req, u, classId, 'member');
    if (!acc.canManage && studentId !== u.id) throw notFound();
    const student = await ctx.db.one(
      `SELECT u.id, u.name, u.student_number, e.status AS enrollment_status
         FROM enrollment e JOIN app_user u ON u.id = e.student_id WHERE e.class_id = $1 AND e.student_id = $2`,
      [classId, studentId],
    );
    if (!student) throw notFound();
    return { u, acc, student };
  }

  app.get('/classes/:classId/progress/:studentId', async (req) => {
    const { classId, studentId } = parse(idParams('classId', 'studentId'), req.params);
    const { acc, student } = await resolve(req, classId, studentId);
    const data = await loadClassData(ctx.db, classId, [studentId]);
    const { flatItems, ...roadmap } = computeRoadmap(data, studentId, { onlyReleased: !acc.canManage });
    return {
      classId,
      student: { id: student.id, name: student.name, studentNumber: student.student_number, enrollmentStatus: student.enrollment_status },
      generatedAt: new Date().toISOString(),
      ...roadmap,
    };
  });

  app.get('/classes/:classId/progress', async (req) => {
    const u = requireAuth(req, ['teacher', 'admin']);
    const { classId } = parse(idParams('classId'), req.params);
    const q = parse(GroupQuery, req.query);
    await classAccess(ctx.db, req, u, classId, 'manage');
    const params: unknown[] = [classId];
    let where = `e.class_id = $1`;
    if (q.status) {
      params.push(q.status);
      where += ` AND e.status = $2`;
    }
    const total = await ctx.db.one(`SELECT count(*) AS n FROM enrollment e WHERE ${where}`, params);
    const students = await ctx.db.query(
      `SELECT u.id, u.name, u.student_number, e.status FROM enrollment e JOIN app_user u ON u.id = e.student_id
        WHERE ${where} ORDER BY u.name, u.id LIMIT ${q.pageSize} OFFSET ${offset(q.page, q.pageSize)}`,
      params,
    );
    const data = await loadClassData(ctx.db, classId, students.map((s) => s.id));
    const items = students.map((s) => {
      const r = computeRoadmap(data, s.id, { onlyReleased: false });
      const counts = r.flatItems.reduce<Record<string, number>>((acc, i) => ((acc[i.status] = (acc[i.status] ?? 0) + 1), acc), {});
      return {
        student: { id: s.id, name: s.name, studentNumber: s.student_number },
        enrollmentStatus: s.status,
        completionPercent: r.completionPercent,
        accreditationPercent: r.accreditationPercent,
        requiredTotal: r.requiredTotal,
        statusCounts: counts,
      };
    });
    return pageOf(items, total.n, q.page, q.pageSize);
  });

  app.get('/classes/:classId/progress/:studentId/pdf', async (req, reply) => {
    const { classId, studentId } = parse(idParams('classId', 'studentId'), req.params);
    const { acc, student } = await resolve(req, classId, studentId);
    const data = await loadClassData(ctx.db, classId, [studentId]);
    const r = computeRoadmap(data, studentId, { onlyReleased: !acc.canManage });
    const now = new Date();

    // Generado bajo demanda y nunca almacenado.
    const doc = new PDFDocument({ size: 'LETTER', margin: 56, info: { Title: 'Reporte de avance ETHI-CODE', Author: 'ETHI-CODE' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

    doc.fontSize(18).fillColor('#1a56db').text('ETHI-CODE · Reporte de avance', { align: 'left' });
    doc.moveDown(0.5).fontSize(10).fillColor('#444')
      .text('Este documento es un reporte de avance generado por la plataforma. No es certificado, constancia ni diploma, y no está avalado por ninguna institución.');
    doc.moveDown().fillColor('#000').fontSize(11);
    doc.text(`Alumno: ${student.name}`);
    if (student.student_number) doc.text(`Matrícula: ${student.student_number}`);
    doc.text(`Clase: ${acc.cls.name}`);
    doc.text(`Fecha de corte: ${fmtDate(now)} (${APP_TIMEZONE})`);
    doc.text(`Avance: ${r.completionPercent}% · Acreditación: ${r.accreditationPercent}% (sobre ${r.requiredTotal} actividades obligatorias)`);
    doc.moveDown();

    doc.fontSize(13).fillColor('#1a56db').text('Cuestionarios y ejercicios entregados');
    doc.moveDown(0.3).fontSize(10).fillColor('#000');
    const evaluations = r.flatItems.filter((i) => i.type !== 'lesson' && i._submitted.length > 0);
    if (!evaluations.length) doc.text('Sin entregas registradas.');
    for (const i of evaluations) {
      const score = i.score !== null ? `${i.score} / 100` : 'Pendiente de calificar';
      doc.font('Helvetica-Bold').text(`${i.title}${i.archived ? ' (histórica)' : ''}`);
      doc.font('Helvetica').text(
        `Estado: ${STATUS_LABEL[i.status]} · Calificación efectiva: ${score} · Criterio: ${i.passingScore} · Última actividad: ${fmtDate(i.lastActivityAt)}`,
      );
      const policy = data.assignments.find((a) => a.id === i.assignmentId);
      for (const t of i._submitted) {
        const visible = acc.canManage || isReleased(t, policy);
        doc.fillColor('#555').text(
          `   Intento ${t.number}: entregado ${fmtDate(t.submitted_at)} · ${t.status === 'graded' && visible ? `calificado ${t.score}` : 'pendiente de calificar'}`,
        );
        doc.fillColor('#000');
      }
      doc.moveDown(0.4);
    }

    const lessons = r.flatItems.filter((i) => i.type === 'lesson' && i.status === 'completed');
    if (lessons.length) {
      doc.moveDown().fontSize(13).fillColor('#1a56db').text('Lecciones completadas');
      doc.moveDown(0.3).fontSize(10).fillColor('#000');
      for (const l of lessons) doc.text(`• ${l.title} — ${fmtDate(l.lastActivityAt)}`);
    }
    doc.end();
    const pdf = await done;

    const safeName = student.name.normalize('NFKD').replace(/[^\w-]+/g, '_').slice(0, 60);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="reporte-avance-${safeName}.pdf"`)
      .send(pdf);
  });
}
