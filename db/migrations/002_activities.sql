-- ETHI-CODE · Modelo simplificado Maestro / Alumno (PLAN_SIMPLIFICACION_ETHICODE)
-- Actividades directas dentro de cada clase: cuestionarios y anuncios.
-- Reutiliza content / content_version / assignment para conservar historial y compatibilidad.

SET search_path TO ethicode;

-- Nuevo tipo de contenido: anuncio con enlaces (sin calificación).
ALTER TABLE content DROP CONSTRAINT content_type_check;
ALTER TABLE content ADD CONSTRAINT content_type_check CHECK (type IN ('lesson','quiz','exercise','announcement'));

-- Cada clase tiene un módulo por defecto donde viven las actividades creadas en un solo paso.
ALTER TABLE module ADD COLUMN is_default boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX module_one_default_idx ON module (class_id) WHERE is_default;
