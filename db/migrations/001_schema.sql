-- ETHI-CODE · Modelo objetivo v2.0 · PostgreSQL 16+
-- Esquema nuevo y aislado. No crea usuarios ni contraseñas de infraestructura.
-- El despliegue concede USAGE y permisos DML mínimos a la cuenta de aplicación.

CREATE SCHEMA IF NOT EXISTS ethicode;
REVOKE ALL ON SCHEMA ethicode FROM PUBLIC;
SET search_path TO ethicode;

-- ---------------------------------------------------------------- cuentas
CREATE TABLE institution_domain (
  domain varchar(100) PRIMARY KEY CHECK (domain = lower(domain)),
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE app_user (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(200) NOT NULL,
  email varchar(254) NOT NULL UNIQUE,
  institution_domain varchar(100) REFERENCES institution_domain(domain) ON DELETE RESTRICT,
  student_number varchar(20),
  role text NOT NULL DEFAULT 'student' CHECK (role IN ('student','teacher','admin')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  password_hash text NOT NULL,
  email_verified_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (email = lower(email)),
  CHECK (student_number IS NULL OR (institution_domain IS NOT NULL AND student_number ~ '^[0-9]{6,20}$')),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  UNIQUE (institution_domain, student_number)
);
CREATE INDEX app_user_role_status_idx ON app_user (role, status);
CREATE INDEX app_user_created_idx ON app_user (created_at DESC, id);

CREATE TABLE session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  token_hash text NOT NULL UNIQUE,
  csrf_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_user_active_idx ON session (user_id) WHERE revoked_at IS NULL;
CREATE INDEX session_expires_idx ON session (expires_at);

CREATE TABLE auth_token (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('verify_email','reset_password')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_token_user_kind_idx ON auth_token (user_id, kind) WHERE used_at IS NULL;
CREATE INDEX auth_token_expires_idx ON auth_token (expires_at);

-- ---------------------------------------------------------------- privacidad
CREATE TABLE legal_document (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('privacy','terms')),
  version varchar(200) NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  is_current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (type, version)
);
CREATE UNIQUE INDEX legal_document_one_current_idx ON legal_document (type) WHERE is_current;

CREATE TABLE consent (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  document_id uuid NOT NULL REFERENCES legal_document(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, document_id)
);

CREATE TABLE user_preference (
  user_id uuid PRIMARY KEY REFERENCES app_user(id) ON DELETE RESTRICT,
  notifications boolean NOT NULL DEFAULT false,
  anonymous_statistics boolean NOT NULL DEFAULT false
);

CREATE TABLE privacy_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  type text NOT NULL CHECK (type IN ('access','rectification','cancellation','opposition','revocation','portability')),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','in_review','resolved','rejected')),
  response text,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status IN ('resolved','rejected')) = (closed_at IS NOT NULL))
);
CREATE INDEX privacy_request_user_idx ON privacy_request (user_id, created_at DESC);
CREATE INDEX privacy_request_status_idx ON privacy_request (status, created_at DESC);

-- ---------------------------------------------------------------- clases
CREATE TABLE classroom (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  name varchar(200) NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  invite_hash text UNIQUE,
  invite_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((invite_hash IS NULL) = (invite_expires_at IS NULL))
);
CREATE INDEX classroom_teacher_status_idx ON classroom (teacher_id, status);

CREATE TABLE enrollment (
  class_id uuid NOT NULL REFERENCES classroom(id) ON DELETE RESTRICT,
  student_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  PRIMARY KEY (class_id, student_id),
  CHECK ((status = 'removed') = (removed_at IS NOT NULL))
);
CREATE INDEX enrollment_student_idx ON enrollment (student_id, status);

CREATE TABLE module (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES classroom(id) ON DELETE RESTRICT,
  title varchar(200) NOT NULL,
  description text NOT NULL DEFAULT '',
  position integer NOT NULL CHECK (position > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  UNIQUE (id, class_id)
);
CREATE UNIQUE INDEX module_active_position_idx ON module (class_id, position) WHERE status = 'active';

-- ---------------------------------------------------------------- contenido
CREATE TABLE content (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  type text NOT NULL CHECK (type IN ('lesson','quiz','exercise')),
  title varchar(200) NOT NULL,
  title_key text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- RF-13: título normalizado único por autor entre contenidos no archivados.
CREATE UNIQUE INDEX content_owner_title_idx ON content (owner_id, title_key) WHERE status <> 'archived';
CREATE INDEX content_owner_idx ON content (owner_id, created_at DESC, id);

CREATE TABLE content_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content_id uuid NOT NULL REFERENCES content(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version > 0),
  title text NOT NULL,
  body text NOT NULL,
  source_urls jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(source_urls) = 'array'),
  questions jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(questions) = 'array'),
  answer_keys jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(answer_keys) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (content_id, version)
);

-- ---------------------------------------------------------------- actividades
CREATE TABLE assignment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES classroom(id) ON DELETE RESTRICT,
  module_id uuid NOT NULL,
  content_version_id uuid NOT NULL REFERENCES content_version(id) ON DELETE RESTRICT,
  position integer NOT NULL CHECK (position > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  opens_at timestamptz,
  due_at timestamptz,
  passing_score numeric(5,2) NOT NULL CHECK (passing_score BETWEEN 0 AND 100),
  max_attempts integer CHECK (max_attempts >= 1),
  grade_strategy text NOT NULL CHECK (grade_strategy IN ('best','latest')),
  grading_mode text NOT NULL CHECK (grading_mode IN ('automatic','manual')),
  feedback_release text NOT NULL CHECK (feedback_release IN ('after_grading','after_close')),
  required boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, class_id),
  FOREIGN KEY (module_id, class_id) REFERENCES module(id, class_id) ON DELETE RESTRICT,
  CHECK (due_at IS NULL OR opens_at IS NULL OR due_at > opens_at),
  CHECK (feedback_release <> 'after_close' OR due_at IS NOT NULL)
);
CREATE INDEX assignment_class_status_idx ON assignment (class_id, status);
CREATE INDEX assignment_module_idx ON assignment (module_id, position, id);
CREATE INDEX assignment_due_idx ON assignment (due_at) WHERE status = 'published';

CREATE TABLE lesson_completion (
  assignment_id uuid NOT NULL,
  class_id uuid NOT NULL,
  student_id uuid NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assignment_id, student_id),
  FOREIGN KEY (assignment_id, class_id) REFERENCES assignment(id, class_id) ON DELETE RESTRICT,
  FOREIGN KEY (class_id, student_id) REFERENCES enrollment(class_id, student_id) ON DELETE RESTRICT
);

CREATE TABLE attempt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id uuid NOT NULL,
  class_id uuid NOT NULL,
  student_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  status text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','graded')),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  answers jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(answers) = 'array'),
  score numeric(5,2) CHECK (score BETWEEN 0 AND 100),
  teacher_comment text,
  feedback jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(feedback) = 'array'),
  started_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  graded_at timestamptz,
  UNIQUE (assignment_id, student_id, number),
  FOREIGN KEY (assignment_id, class_id) REFERENCES assignment(id, class_id) ON DELETE RESTRICT,
  FOREIGN KEY (class_id, student_id) REFERENCES enrollment(class_id, student_id) ON DELETE RESTRICT,
  CHECK (
    (status = 'in_progress' AND submitted_at IS NULL AND graded_at IS NULL AND score IS NULL) OR
    (status = 'submitted' AND submitted_at IS NOT NULL AND graded_at IS NULL AND score IS NULL) OR
    (status = 'graded' AND submitted_at IS NOT NULL AND graded_at IS NOT NULL AND score IS NOT NULL)
  )
);
-- Un solo intento abierto por alumno y actividad.
CREATE UNIQUE INDEX attempt_one_open_idx ON attempt (assignment_id, student_id) WHERE status = 'in_progress';
-- Bandeja de revisión e historial.
CREATE INDEX attempt_review_inbox_idx ON attempt (class_id, submitted_at) WHERE status = 'submitted';
CREATE INDEX attempt_student_idx ON attempt (student_id, assignment_id, number);

CREATE TABLE grade_revision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES attempt(id) ON DELETE RESTRICT,
  grader_id uuid REFERENCES app_user(id) ON DELETE RESTRICT,
  score numeric(5,2) NOT NULL CHECK (score BETWEEN 0 AND 100),
  comment text NOT NULL,
  feedback jsonb NOT NULL CHECK (jsonb_typeof(feedback) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX grade_revision_attempt_idx ON grade_revision (attempt_id, created_at);

CREATE TABLE review_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES attempt(id) ON DELETE RESTRICT,
  reason text NOT NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX review_request_one_open_idx ON review_request (attempt_id) WHERE resolved_at IS NULL;

-- ---------------------------------------------------------------- insignias
CREATE TABLE badge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id uuid NOT NULL REFERENCES classroom(id) ON DELETE RESTRICT,
  name varchar(200) NOT NULL,
  description text NOT NULL,
  icon_key text NOT NULL CHECK (icon_key IN ('book','shield','star','code','trophy')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, class_id)
);
CREATE INDEX badge_class_idx ON badge (class_id, status);

CREATE TABLE badge_award (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  badge_id uuid NOT NULL,
  class_id uuid NOT NULL,
  student_id uuid NOT NULL,
  awarded_by uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  reason text NOT NULL,
  awarded_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  FOREIGN KEY (badge_id, class_id) REFERENCES badge(id, class_id) ON DELETE RESTRICT,
  FOREIGN KEY (class_id, student_id) REFERENCES enrollment(class_id, student_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX badge_award_one_active_idx ON badge_award (badge_id, student_id) WHERE revoked_at IS NULL;
CREATE INDEX badge_award_class_student_idx ON badge_award (class_id, student_id, awarded_at DESC);

-- ---------------------------------------------------------------- normativas
CREATE TABLE norm (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title varchar(200) NOT NULL,
  summary text NOT NULL,
  official_url text NOT NULL CHECK (official_url ~ '^https://'),
  reviewed_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE norm_scope (
  norm_id uuid NOT NULL REFERENCES norm(id) ON DELETE RESTRICT,
  technical_role text NOT NULL CHECK (technical_role IN ('backend','data_ai','architecture')),
  project_type text NOT NULL CHECK (project_type IN ('cloud_microservices','monolith')),
  PRIMARY KEY (norm_id, technical_role, project_type)
);
CREATE INDEX norm_scope_filter_idx ON norm_scope (technical_role, project_type, norm_id);

-- ---------------------------------------------------------------- operación
CREATE TABLE audit_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid REFERENCES app_user(id) ON DELETE RESTRICT,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id uuid,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_event_resource_idx ON audit_event (resource_type, resource_id, created_at DESC);
CREATE INDEX audit_event_actor_idx ON audit_event (actor_id, created_at DESC);

CREATE TABLE idempotency_record (
  user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
  key uuid NOT NULL,
  operation text NOT NULL,
  request_hash text NOT NULL,
  response_code integer NOT NULL,
  response_body jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, key, operation)
);
CREATE INDEX idempotency_record_expires_idx ON idempotency_record (expires_at);

-- Única semilla: dominio institucional confirmado.
INSERT INTO institution_domain (domain, active) VALUES ('ids.upchiapas.edu.mx', true);
