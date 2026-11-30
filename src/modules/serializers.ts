import { iso } from '../lib/util.js';

/** Proyección de cuenta: nunca incluye password_hash. */
export function serializeUser(u: any) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    status: u.status,
    studentNumber: u.student_number ?? null,
    institutionDomain: u.institution_domain ?? null,
    emailVerified: !!u.email_verified_at,
    createdAt: iso(u.created_at),
  };
}

export function serializeClass(c: any, opts: { includeOwnerFields: boolean }) {
  const out: Record<string, unknown> = {
    id: c.id,
    name: c.name,
    description: c.description,
    status: c.status,
    teacher: { id: c.teacher_id, name: c.teacher_name },
    createdAt: iso(c.created_at),
  };
  if (opts.includeOwnerFields) {
    // El código nunca se lista: solo su caducidad.
    out.invitationExpiresAt = c.invite_expires_at && new Date(c.invite_expires_at) > new Date() ? iso(c.invite_expires_at) : null;
    out.activeStudents = c.active_students ?? 0;
  }
  if (c.membership_status !== undefined && c.membership_status !== null) out.membershipStatus = c.membership_status;
  return out;
}

export function serializeModule(m: any) {
  return { id: m.id, classId: m.class_id, title: m.title, description: m.description, position: m.position, status: m.status };
}

export function serializeMember(m: any) {
  return {
    student: { id: m.student_id, name: m.name, email: m.email, studentNumber: m.student_number ?? null },
    status: m.status,
    joinedAt: iso(m.joined_at),
    removedAt: iso(m.removed_at),
  };
}

export function serializePolicy(a: any) {
  return {
    passingScore: a.passing_score,
    maxAttempts: a.max_attempts,
    gradeStrategy: a.grade_strategy,
    gradingMode: a.grading_mode,
    feedbackRelease: a.feedback_release,
    required: a.required,
  };
}

export function serializeBadge(b: any) {
  return { id: b.id, classId: b.class_id, name: b.name, description: b.description, iconKey: b.icon_key, status: b.status, createdAt: iso(b.created_at) };
}

export function serializeAward(a: any) {
  return {
    id: a.id,
    badge: { id: a.badge_id, name: a.badge_name, iconKey: a.icon_key },
    classId: a.class_id,
    student: { id: a.student_id, name: a.student_name },
    awardedBy: a.awarded_by,
    reason: a.reason,
    awardedAt: iso(a.awarded_at),
    revokedAt: iso(a.revoked_at),
  };
}

export function serializeNorm(n: any) {
  return {
    id: n.id,
    title: n.title,
    summary: n.summary,
    officialUrl: n.official_url,
    reviewedAt: iso(n.reviewed_at),
    status: n.status,
    scopes: (n.scopes ?? []).map((s: any) => ({ technicalRole: s.technical_role, projectType: s.project_type })),
  };
}

export function serializeLegal(d: any, withBody = true) {
  return {
    id: d.id,
    type: d.type,
    version: d.version,
    title: d.title,
    ...(withBody ? { body: d.body } : {}),
    isCurrent: d.is_current,
    createdAt: iso(d.created_at),
  };
}

export function serializePrivacyRequest(r: any) {
  return {
    id: r.id,
    userId: r.user_id,
    type: r.type,
    description: r.description,
    status: r.status,
    response: r.response ?? null,
    closedAt: iso(r.closed_at),
    createdAt: iso(r.created_at),
  };
}
