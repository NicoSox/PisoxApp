-- ══════════════════════════════════════════════════════════════════════════
-- Migración: lugares → habitaciones → categorías → trabajos con garantía,
-- planos y firma/sello de los certificados (dic 2026)
-- YA NO HACE FALTA CORRERLO A MANO: el backend lo aplica solo al arrancar
-- (src/utils/migraciones.js). Queda como referencia de qué cambia.
-- ══════════════════════════════════════════════════════════════════════════

-- 1. Más tipos de lugar (casa, depto, negocio, oficina, empresa, otro)
ALTER TABLE propiedades
  MODIFY tipo ENUM('casa','departamento','negocio','oficina','empresa','otro') NOT NULL DEFAULT 'casa';

-- 2. Habitaciones del lugar (las crea el cliente)
CREATE TABLE IF NOT EXISTS habitaciones (
  id            INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  propiedad_id  INT UNSIGNED NOT NULL,
  nombre        VARCHAR(100) NOT NULL,
  tipo          VARCHAR(30)  NOT NULL DEFAULT 'otro',
  piso          VARCHAR(30)  DEFAULT NULL,
  notas         VARCHAR(255) DEFAULT NULL,
  orden         INT          NOT NULL DEFAULT 0,
  activo        TINYINT(1)   NOT NULL DEFAULT 1,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_hab_propiedad (propiedad_id),
  CONSTRAINT fk_hab_propiedad FOREIGN KEY (propiedad_id) REFERENCES propiedades(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Los equipos (entidades) pasan a colgar de una habitación de verdad
ALTER TABLE entidades
  ADD COLUMN habitacion_id INT UNSIGNED DEFAULT NULL AFTER propiedad_id,
  MODIFY habitacion VARCHAR(100) DEFAULT NULL;
ALTER TABLE entidades
  ADD CONSTRAINT fk_ent_habitacion FOREIGN KEY (habitacion_id) REFERENCES habitaciones(id) ON DELETE SET NULL;

-- 3b. Pasar las habitaciones que hoy están escritas a mano en cada equipo
INSERT INTO habitaciones (propiedad_id, nombre)
  SELECT DISTINCT e.propiedad_id, e.habitacion
  FROM entidades e
  WHERE e.habitacion IS NOT NULL AND e.habitacion <> '';
UPDATE entidades e
  JOIN habitaciones h ON h.propiedad_id = e.propiedad_id AND h.nombre = e.habitacion
  SET e.habitacion_id = h.id
  WHERE e.habitacion_id IS NULL;

-- 4. El pedido del cliente dice qué tipo de trabajo y en qué habitación
ALTER TABLE visitas_tecnicas
  ADD COLUMN habitacion_id   INT UNSIGNED DEFAULT NULL AFTER propiedad_id,
  ADD COLUMN tipo_trabajo_id INT UNSIGNED DEFAULT NULL AFTER habitacion_id,
  ADD COLUMN motivo ENUM('servicio','plano_electrico') NOT NULL DEFAULT 'servicio' AFTER tipo_trabajo_id;
ALTER TABLE visitas_tecnicas
  ADD CONSTRAINT fk_vis_habitacion FOREIGN KEY (habitacion_id)   REFERENCES habitaciones(id)  ON DELETE SET NULL,
  ADD CONSTRAINT fk_vis_tipo       FOREIGN KEY (tipo_trabajo_id) REFERENCES tipos_trabajo(id) ON DELETE SET NULL;

-- 5. Relevamientos y trabajos quedan atados a la habitación
--    (un trabajo de pintura puede no tener "equipo", pero sí habitación)
ALTER TABLE relevamientos
  ADD COLUMN habitacion_id INT UNSIGNED DEFAULT NULL AFTER entidad_id;
ALTER TABLE relevamientos
  ADD CONSTRAINT fk_rel_habitacion FOREIGN KEY (habitacion_id) REFERENCES habitaciones(id) ON DELETE SET NULL;

ALTER TABLE trabajos_cliente
  ADD COLUMN habitacion_id      INT UNSIGNED DEFAULT NULL AFTER entidad_id,
  ADD COLUMN certificado_codigo VARCHAR(24)  DEFAULT NULL;
ALTER TABLE trabajos_cliente
  ADD CONSTRAINT fk_tc_habitacion FOREIGN KEY (habitacion_id) REFERENCES habitaciones(id) ON DELETE SET NULL;
UPDATE trabajos_cliente tc
  JOIN entidades e ON e.id = tc.entidad_id
  SET tc.habitacion_id = e.habitacion_id
  WHERE tc.habitacion_id IS NULL;

-- 6. Planos (eléctrico y otros) — imagen o PDF que sube el equipo
CREATE TABLE IF NOT EXISTS planos (
  id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  propiedad_id   INT UNSIGNED NOT NULL,
  habitacion_id  INT UNSIGNED DEFAULT NULL,
  trabajo_id     INT UNSIGNED DEFAULT NULL,
  tipo           VARCHAR(30)  NOT NULL DEFAULT 'electrico',
  titulo         VARCHAR(150) NOT NULL,
  archivo_url    VARCHAR(500) NOT NULL,
  es_pdf         TINYINT(1)   NOT NULL DEFAULT 0,
  notas          TEXT         DEFAULT NULL,
  subido_por     INT UNSIGNED DEFAULT NULL,
  activo         TINYINT(1)   NOT NULL DEFAULT 1,
  created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_planos_propiedad (propiedad_id),
  CONSTRAINT fk_plano_propiedad  FOREIGN KEY (propiedad_id)  REFERENCES propiedades(id)      ON DELETE CASCADE,
  CONSTRAINT fk_plano_habitacion FOREIGN KEY (habitacion_id) REFERENCES habitaciones(id)     ON DELETE SET NULL,
  CONSTRAINT fk_plano_trabajo    FOREIGN KEY (trabajo_id)    REFERENCES trabajos_cliente(id) ON DELETE SET NULL,
  CONSTRAINT fk_plano_usuario    FOREIGN KEY (subido_por)    REFERENCES users(id)            ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Firma y sello de los certificados de garantía (los carga el admin general)
CREATE TABLE IF NOT EXISTS firma_sello (
  tipo             ENUM('firma','sello') NOT NULL PRIMARY KEY,
  imagen           MEDIUMTEXT   NOT NULL,
  aclaracion       VARCHAR(150) DEFAULT NULL,
  cargo            VARCHAR(100) DEFAULT NULL,
  actualizado_por  INT UNSIGNED DEFAULT NULL,
  updated_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_fs_usuario FOREIGN KEY (actualizado_por) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
