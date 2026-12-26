// src/utils/migraciones.js
// ══════════════════════════════════════════════════════════════════════════
// La base se pone al día SOLA al arrancar el servidor (dic 2026).
// En Hostinger no se pueden correr scripts a mano, así que cada vez que se
// sube el backend y arranca, esto revisa qué tablas, columnas y relaciones
// faltan y las crea o ajusta. Es seguro correrlo muchas veces: lo que ya
// está, no lo toca.
//
//   · Antes de cada cambio se mira information_schema (si ya existe, se salta).
//   · Los rellenos de datos (pasar lo viejo a lo nuevo) se hacen UNA sola vez:
//     quedan anotados en la tabla schema_migraciones.
//   · Si arrancan dos procesos a la vez, solo uno migra (GET_LOCK).
//   · Si algo falla, se avisa en el log y el servidor arranca igual.
//
// Para agregar un cambio nuevo: sumar un paso al final de PASOS.
// ══════════════════════════════════════════════════════════════════════════

import { aligerar } from './firmas.js'

const TABLAS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'

function crearHelpers(db) {
  const uno = async (sql, params = []) => (await db.query(sql, params))[0][0]

  const tablaExiste = async (tabla) => !!(await uno(
    `SELECT 1 AS si FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [tabla]))

  const columna = (tabla, col) => uno(
    `SELECT COLUMN_TYPE AS tipo, IS_NULLABLE AS nulo, COLUMN_DEFAULT AS defecto
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [tabla, col])

  const fkExiste = async (tabla, nombre) => !!(await uno(
    `SELECT 1 AS si FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'`, [tabla, nombre]))

  // El tipo exacto de un id (INT UNSIGNED, INT, BIGINT...): las columnas que
  // lo referencian tienen que ser iguales o la relación no se puede crear.
  const tipoId = async (tabla) => {
    const c = await columna(tabla, 'id')
    return c ? c.tipo.toUpperCase() : 'INT UNSIGNED'
  }

  async function agregarColumna(tabla, col, definicion, despuesDe) {
    if (!(await tablaExiste(tabla))) return false
    if (await columna(tabla, col)) return false
    const despues = despuesDe && (await columna(tabla, despuesDe)) ? ` AFTER \`${despuesDe}\`` : ''
    await db.query(`ALTER TABLE \`${tabla}\` ADD COLUMN \`${col}\` ${definicion}${despues}`)
    return true
  }

  // Las relaciones son "lindas de tener": si hay datos viejos inconsistentes
  // y no se puede crear, se avisa y se sigue (la app funciona igual).
  async function agregarFk(tabla, nombre, col, refTabla, alBorrar = 'SET NULL') {
    if (!(await tablaExiste(tabla)) || !(await tablaExiste(refTabla))) return false
    if (await fkExiste(tabla, nombre)) return false
    try {
      await db.query(
        `ALTER TABLE \`${tabla}\` ADD CONSTRAINT \`${nombre}\` FOREIGN KEY (\`${col}\`) REFERENCES \`${refTabla}\`(id) ON DELETE ${alBorrar}`)
      return true
    } catch (e) {
      console.warn(`[migraciones] ⚠️  No se pudo crear la relación ${nombre} (${tabla}.${col} → ${refTabla}): ${e.message}`)
      return false
    }
  }

  // Suma valores a un ENUM sin perder los que ya tiene
  async function asegurarEnum(tabla, col, valores) {
    const c = await columna(tabla, col)
    if (!c || !/^enum\(/i.test(c.tipo)) return false
    const actuales = [...c.tipo.matchAll(/'((?:[^']|'')*)'/g)].map(m => m[1].replace(/''/g, "'"))
    const faltan = valores.filter(v => !actuales.includes(v))
    if (!faltan.length) return false
    const lista = [...actuales, ...faltan].map(v => `'${v.replace(/'/g, "''")}'`).join(',')
    const nulo = c.nulo === 'YES' ? 'NULL' : 'NOT NULL'
    // MariaDB devuelve el default entre comillas ('casa') o la palabra NULL
    const sinDefecto = c.defecto == null || String(c.defecto).toUpperCase() === 'NULL'
    const defecto = sinDefecto
      ? (c.nulo === 'YES' ? ' DEFAULT NULL' : '')
      : ` DEFAULT '${String(c.defecto).replace(/^'|'$/g, '').replace(/'/g, "''")}'`
    await db.query(`ALTER TABLE \`${tabla}\` MODIFY \`${col}\` ENUM(${lista}) ${nulo}${defecto}`)
    return true
  }

  async function permitirNulo(tabla, col) {
    const c = await columna(tabla, col)
    if (!c || c.nulo === 'YES') return false
    await db.query(`ALTER TABLE \`${tabla}\` MODIFY \`${col}\` ${c.tipo} DEFAULT NULL`)
    return true
  }

  const indiceExiste = async (tabla, nombre) => !!(await uno(
    `SELECT 1 AS si FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`, [tabla, nombre]))

  return { uno, tablaExiste, columna, fkExiste, indiceExiste, tipoId, agregarColumna, agregarFk, asegurarEnum, permitirNulo }
}

// ── Los pasos, en orden ──────────────────────────────────────────────────────
// `unaVez: true` = relleno de datos que se anota y no se repite.
const PASOS = [
  {
    // Una base vieja o vacía: crea las tablas del sistema que falten. Los datos
    // de ejemplo (rubros, provincias...) se cargan solo en las recién creadas.
    id: '2026-12-tablas-base',
    descripcion: 'Tablas base del sistema',
    async correr(db, h) {
      const { SQL } = await import('./initDb.js')
      const nuevas = new Set()
      const partes = SQL.split(';').map(x => x.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean)
      for (const st of partes) {
        const crea = /^CREATE TABLE IF NOT EXISTS\s+`?(\w+)/i.exec(st), pone = /^INSERT INTO\s+`?(\w+)/i.exec(st)
        if (crea) {
          if (await h.tablaExiste(crea[1])) continue
          await db.query(st)
          nuevas.add(crea[1])
        } else if (pone) {
          if (nuevas.has(pone[1])) await db.query(st)
        } else if (nuevas.size) {
          await db.query(st).catch(e => console.warn('[migraciones] ⚠️  ', e.message))
        }
      }
      if (nuevas.size) console.log(`[migraciones] Tablas creadas: ${[...nuevas].join(', ')}`)
      const idLoc = await h.tipoId('localidades')
      await h.agregarColumna('zonas', 'localidad_id', `${idLoc} DEFAULT NULL`)
      await h.agregarColumna('propiedades', 'localidad_id', `${idLoc} DEFAULT NULL`)
    },
  },
  {
    id: '2026-08-entidades',
    descripcion: 'Equipos por habitación (entidades)',
    async correr(db, h) {
      if (!(await h.tablaExiste('entidades'))) {
        const idProp = await h.tipoId('propiedades')
        const idTipo = await h.tipoId('tipos_trabajo')
        const idSub = await h.tipoId('subtipos_trabajo')
        await db.query(`CREATE TABLE IF NOT EXISTS entidades (
          id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
          propiedad_id ${idProp} NOT NULL,
          nombre VARCHAR(150) NOT NULL,
          habitacion VARCHAR(100) DEFAULT NULL,
          tipo_trabajo_id ${idTipo} DEFAULT NULL,
          subtipo_trabajo_id ${idSub} DEFAULT NULL,
          foto_perfil_url VARCHAR(500) DEFAULT NULL,
          datos_tecnicos JSON DEFAULT NULL,
          activo TINYINT(1) NOT NULL DEFAULT 1,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          KEY idx_ent_propiedad (propiedad_id)
        ) ${TABLAS}`)
        await h.agregarFk('entidades', 'fk_ent_propiedad', 'propiedad_id', 'propiedades', 'CASCADE')
        await h.agregarFk('entidades', 'fk_ent_tipo', 'tipo_trabajo_id', 'tipos_trabajo')
        await h.agregarFk('entidades', 'fk_ent_subtipo', 'subtipo_trabajo_id', 'subtipos_trabajo')
      }
      const idEnt = await h.tipoId('entidades')
      await h.agregarColumna('relevamientos', 'entidad_id', `${idEnt} DEFAULT NULL`, 'visita_id')
      await h.agregarFk('relevamientos', 'fk_rel_entidad', 'entidad_id', 'entidades')
      await h.agregarColumna('trabajos_cliente', 'entidad_id', `${idEnt} DEFAULT NULL`, 'propiedad_id')
      await h.agregarFk('trabajos_cliente', 'fk_tc_entidad', 'entidad_id', 'entidades')
    },
  },
  {
    id: '2026-08-trabajos-presupuestando',
    descripcion: 'Estado "presupuestando" y horas estimadas en trabajos',
    async correr(db, h) {
      await h.asegurarEnum('trabajos_cliente', 'estado', [
        'presupuestando', 'presupuestado', 'aprobado', 'agendado', 'en_curso', 'completado', 'cancelado', 'reprogramar',
      ])
      await h.agregarColumna('trabajos_cliente', 'horas_estimadas', 'DECIMAL(4,2) NOT NULL DEFAULT 1.00', 'descripcion')
    },
  },
  {
    id: '2026-12-lugares-tipos',
    descripcion: 'Más tipos de lugar (departamento, oficina, empresa)',
    async correr(db, h) {
      await h.asegurarEnum('propiedades', 'tipo', ['casa', 'departamento', 'negocio', 'oficina', 'empresa', 'otro'])
    },
  },
  {
    id: '2026-12-habitaciones',
    descripcion: 'Habitaciones de cada lugar',
    async correr(db, h) {
      const idProp = await h.tipoId('propiedades')
      await db.query(`CREATE TABLE IF NOT EXISTS habitaciones (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        propiedad_id ${idProp} NOT NULL,
        nombre VARCHAR(100) NOT NULL,
        tipo VARCHAR(30) NOT NULL DEFAULT 'otro',
        piso VARCHAR(30) DEFAULT NULL,
        notas VARCHAR(255) DEFAULT NULL,
        orden INT NOT NULL DEFAULT 0,
        activo TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_hab_propiedad (propiedad_id)
      ) ${TABLAS}`)
      await h.agregarFk('habitaciones', 'fk_hab_propiedad', 'propiedad_id', 'propiedades', 'CASCADE')

      const idHab = await h.tipoId('habitaciones')
      const idTipo = await h.tipoId('tipos_trabajo')
      await h.agregarColumna('entidades', 'habitacion_id', `${idHab} DEFAULT NULL`, 'propiedad_id')
      await h.permitirNulo('entidades', 'habitacion')
      await h.agregarFk('entidades', 'fk_ent_habitacion', 'habitacion_id', 'habitaciones')

      await h.agregarColumna('visitas_tecnicas', 'habitacion_id', `${idHab} DEFAULT NULL`, 'propiedad_id')
      await h.agregarColumna('visitas_tecnicas', 'tipo_trabajo_id', `${idTipo} DEFAULT NULL`, 'habitacion_id')
      await h.agregarColumna('visitas_tecnicas', 'motivo', `ENUM('servicio','plano_electrico') NOT NULL DEFAULT 'servicio'`, 'tipo_trabajo_id')
      await h.agregarFk('visitas_tecnicas', 'fk_vis_habitacion', 'habitacion_id', 'habitaciones')
      await h.agregarFk('visitas_tecnicas', 'fk_vis_tipo', 'tipo_trabajo_id', 'tipos_trabajo')

      await h.agregarColumna('relevamientos', 'habitacion_id', `${idHab} DEFAULT NULL`, 'entidad_id')
      await h.agregarFk('relevamientos', 'fk_rel_habitacion', 'habitacion_id', 'habitaciones')

      await h.agregarColumna('trabajos_cliente', 'habitacion_id', `${idHab} DEFAULT NULL`, 'entidad_id')
      await h.agregarColumna('trabajos_cliente', 'certificado_codigo', 'VARCHAR(24) DEFAULT NULL')
      await h.agregarFk('trabajos_cliente', 'fk_tc_habitacion', 'habitacion_id', 'habitaciones')
    },
  },
  {
    id: '2026-12-habitaciones-desde-entidades',
    descripcion: 'Pasar las habitaciones escritas a mano en los equipos a la tabla nueva',
    unaVez: true,
    async correr(db) {
      await db.query(`INSERT INTO habitaciones (propiedad_id, nombre)
        SELECT DISTINCT e.propiedad_id, e.habitacion FROM entidades e
        WHERE e.habitacion IS NOT NULL AND e.habitacion <> ''
          AND NOT EXISTS (SELECT 1 FROM habitaciones h WHERE h.propiedad_id = e.propiedad_id AND h.nombre = e.habitacion)`)
      await db.query(`UPDATE entidades e
        JOIN habitaciones h ON h.propiedad_id = e.propiedad_id AND h.nombre = e.habitacion
        SET e.habitacion_id = h.id WHERE e.habitacion_id IS NULL`)
      await db.query(`UPDATE trabajos_cliente tc JOIN entidades e ON e.id = tc.entidad_id
        SET tc.habitacion_id = e.habitacion_id WHERE tc.habitacion_id IS NULL`)
    },
  },
  {
    id: '2026-12-planos',
    descripcion: 'Planos (eléctrico y otros)',
    async correr(db, h) {
      const [idProp, idHab, idTc, idUser] = await Promise.all([
        h.tipoId('propiedades'), h.tipoId('habitaciones'), h.tipoId('trabajos_cliente'), h.tipoId('users'),
      ])
      await db.query(`CREATE TABLE IF NOT EXISTS planos (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        propiedad_id ${idProp} NOT NULL,
        habitacion_id ${idHab} DEFAULT NULL,
        trabajo_id ${idTc} DEFAULT NULL,
        tipo VARCHAR(30) NOT NULL DEFAULT 'electrico',
        titulo VARCHAR(150) NOT NULL,
        archivo_url VARCHAR(500) NOT NULL,
        es_pdf TINYINT(1) NOT NULL DEFAULT 0,
        notas TEXT DEFAULT NULL,
        subido_por ${idUser} DEFAULT NULL,
        activo TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_planos_propiedad (propiedad_id)
      ) ${TABLAS}`)
      await h.agregarFk('planos', 'fk_plano_propiedad', 'propiedad_id', 'propiedades', 'CASCADE')
      await h.agregarFk('planos', 'fk_plano_habitacion', 'habitacion_id', 'habitaciones')
      await h.agregarFk('planos', 'fk_plano_trabajo', 'trabajo_id', 'trabajos_cliente')
      await h.agregarFk('planos', 'fk_plano_usuario', 'subido_por', 'users')
    },
  },
  {
    id: '2026-12-firma-sello',
    descripcion: 'Firma y sello de los certificados de garantía',
    async correr(db, h) {
      const idUser = await h.tipoId('users')
      await db.query(`CREATE TABLE IF NOT EXISTS firma_sello (
        tipo ENUM('firma','sello') NOT NULL PRIMARY KEY,
        imagen MEDIUMTEXT NOT NULL,
        aclaracion VARCHAR(150) DEFAULT NULL,
        cargo VARCHAR(100) DEFAULT NULL,
        actualizado_por ${idUser} DEFAULT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ${TABLAS}`)
      await h.agregarFk('firma_sello', 'fk_fs_usuario', 'actualizado_por', 'users')
    },
  },
  {
    id: '2026-12-lugar-principal',
    descripcion: 'Lugar principal (uno por tipo: casa, negocio...)',
    async correr(db, h) {
      await h.agregarColumna('propiedades', 'principal', 'TINYINT(1) NOT NULL DEFAULT 0', 'tipo')
    },
  },
  {
    id: '2026-12-lugar-principal-inicial',
    descripcion: 'Marcar como principal el primer lugar de cada tipo de cada cliente',
    unaVez: true,
    async correr(db) {
      await db.query(`UPDATE propiedades p
        JOIN (SELECT MIN(id) AS id FROM propiedades WHERE activo = 1 GROUP BY cliente_id, tipo) primero ON primero.id = p.id
        SET p.principal = 1
        WHERE NOT EXISTS (SELECT 1 FROM (SELECT cliente_id, tipo FROM propiedades WHERE principal = 1 AND activo = 1) ya
                          WHERE ya.cliente_id = p.cliente_id AND ya.tipo = p.tipo)`)
    },
  },
  {
    id: '2026-12-zonas-por-ciudad',
    descripcion: 'Zonas con el mismo nombre en distintas ciudades (ej: "Centro")',
    async correr(db, h) {
      if (!(await h.tablaExiste('zonas')) || !(await h.columna('zonas', 'localidad_id'))) return
      if (!(await h.indiceExiste('zonas', 'uq_zona_ciudad'))) {
        await db.query(`ALTER TABLE zonas ADD UNIQUE KEY uq_zona_ciudad (localidad_id, nombre)`)
      }
      if (await h.indiceExiste('zonas', 'uq_zonas_nombre')) {
        await db.query(`ALTER TABLE zonas DROP INDEX uq_zonas_nombre`)
      }
    },
  },
  {
    // created_at pasa a ser la fecha del ticket (la que trae el mail o la pantalla);
    // fecha_subida guarda cuándo lo cargamos, y motivo_fecha qué pasó si no coinciden.
    id: '2026-12-tickets-fecha-subida',
    descripcion: 'Tickets: fecha de subida y motivo cuando no coincide con la del ticket',
    async correr(db, h) {
      await h.agregarColumna('tickets', 'fecha_subida', 'DATETIME NULL DEFAULT NULL', 'created_at')
      await h.agregarColumna('tickets', 'motivo_fecha', 'VARCHAR(255) NULL DEFAULT NULL', 'fecha_subida')
    },
  },
  {
    // Los tickets viejos se subieron el mismo día que se crearon en la app.
    id: '2026-12-tickets-fecha-subida-inicial',
    descripcion: 'Tickets existentes: fecha de subida = fecha de creación',
    unaVez: true,
    async correr(db, h) {
      if (!(await h.columna('tickets', 'fecha_subida'))) throw new Error('falta la columna fecha_subida')
      await db.query(`UPDATE tickets SET fecha_subida = created_at WHERE fecha_subida IS NULL`)
    },
  },
  {
    // Etiqueta con QR pegada en cada elemento: el token es lo que va en el QR
    // (no el id, para que no se puedan adivinar etiquetas de otros clientes).
    id: '2026-12-entidades-qr',
    descripcion: 'Elementos: token para la etiqueta con QR',
    async correr(db, h) {
      await h.agregarColumna('entidades', 'qr_token', 'VARCHAR(16) NULL DEFAULT NULL')
      if (!(await h.indiceExiste('entidades', 'uq_entidades_qr_token'))) {
        await db.query(`ALTER TABLE entidades ADD UNIQUE KEY uq_entidades_qr_token (qr_token)`)
      }
    },
  },
  {
    // Qué recibe cada técnico/relevador lo decide administración: Mercado Libre
    // (ml_habilitado, ya existía) y trabajos/visitas de clientes (esto). Por
    // defecto 1 para que nadie deje de recibir lo que ya recibía.
    id: '2026-12-users-recibe-clientes',
    descripcion: 'Usuarios: si reciben visitas y trabajos de clientes',
    async correr(db, h) {
      await h.agregarColumna('users', 'recibe_clientes', 'TINYINT(1) NOT NULL DEFAULT 1')
    },
  },
  {
    // El técnico no decide qué hace: solo puede pedir que no lo tengan en
    // cuenta para una visita o trabajo; administración acepta o rechaza.
    id: '2026-12-solicitudes-baja',
    descripcion: 'Pedidos del técnico para no hacer una visita o trabajo',
    async correr(db, h) {
      await db.query(`CREATE TABLE IF NOT EXISTS solicitudes_baja (
        id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        tipo            ENUM('visita','trabajo') NOT NULL,
        ref_id          INT UNSIGNED NOT NULL,
        tecnico_id      INT UNSIGNED NOT NULL,
        motivo          VARCHAR(255) NOT NULL,
        estado          ENUM('pendiente','aceptada','rechazada') NOT NULL DEFAULT 'pendiente',
        respuesta       VARCHAR(255) DEFAULT NULL,
        respondido_por  INT UNSIGNED DEFAULT NULL,
        respondido_at   DATETIME DEFAULT NULL,
        created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_sb_estado (estado),
        KEY idx_sb_ref (tipo, ref_id),
        KEY idx_sb_tecnico (tecnico_id)
      ) ${TABLAS}`)
    },
  },
  {
    // En qué rubros trabaja cada técnico. Sin filas = hace de todo.
    id: '2026-12-tecnico-especialidades',
    descripcion: 'Especialidades (rubros) de cada técnico',
    async correr(db, h) {
      await db.query(`CREATE TABLE IF NOT EXISTS tecnico_especialidades (
        tecnico_id      INT UNSIGNED NOT NULL,
        tipo_trabajo_id INT UNSIGNED NOT NULL,
        PRIMARY KEY (tecnico_id, tipo_trabajo_id),
        KEY idx_te_tipo (tipo_trabajo_id)
      ) ${TABLAS}`)
    },
  },
  {
    // Una persona puede relevar, ejecutar trabajos o las dos cosas. Por
    // defecto 1: hasta ahora las visitas se repartían entre todos.
    id: '2026-12-users-hace-relevamientos',
    descripcion: 'Usuarios: si hacen relevamientos',
    async correr(db, h) {
      await h.agregarColumna('users', 'hace_relevamientos', 'TINYINT(1) NOT NULL DEFAULT 1')
    },
  },
  {
    id: '2026-12-lista-precios',
    descripcion: 'Lista de precios de la empresa y detalle de los relevamientos',
    async correr(db, h) {
      await db.query(`CREATE TABLE IF NOT EXISTS lista_precios (
        id              INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        clase           ENUM('mano_obra','material') NOT NULL DEFAULT 'mano_obra',
        tipo_trabajo_id INT UNSIGNED DEFAULT NULL,
        nombre          VARCHAR(150) NOT NULL,
        unidad          VARCHAR(20)  NOT NULL DEFAULT 'unidad',
        precio          DECIMAL(12,2) NOT NULL DEFAULT 0,
        activo          TINYINT(1)   NOT NULL DEFAULT 1,
        created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        KEY idx_lp_tipo (tipo_trabajo_id)
      ) ${TABLAS}`)
      if (await h.tablaExiste('relevamientos')) await h.agregarColumna('relevamientos', 'items', 'LONGTEXT NULL DEFAULT NULL')
      if (await h.tablaExiste('configuracion')) {
        await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES
          ('dias_relevamiento', '1,2,3,4,5', 'Días habilitados para relevamiento'),
          ('presupuesto_iva', '0', 'IVA que se aplica a los presupuestos automáticos (%)'),
          ('presupuesto_adelanto', '0', 'Adelanto que se pide en los presupuestos automáticos (%, 0 = no pedir)')`)
      }
    },
  },
  {
    // Era un .sql que se corría a mano; la asignación automática ahora lo usa
    id: '2026-12-ml-dia-puntual',
    descripcion: 'Mercado Libre: días sueltos fuera de la rotación',
    async correr(db, h) {
      if (!(await h.tablaExiste('schedule_mercadolibre'))) return
      await h.permitirNulo('schedule_mercadolibre', 'semana_del_mes')
      await h.permitirNulo('schedule_mercadolibre', 'dia_semana')
      await h.agregarColumna('schedule_mercadolibre', 'fecha', 'DATE NULL DEFAULT NULL')
      await h.agregarColumna('schedule_mercadolibre', 'es_bucle', 'TINYINT(1) NOT NULL DEFAULT 1')
    },
  },
  {
    // Horario de trabajo, cuánto lleva cada cosa y bloques reales en la agenda
    id: '2026-12-agenda-horarios',
    descripcion: 'Agenda: horario de trabajo, duración de los trabajos y bloques ocupados',
    async correr(db, h) {
      await h.agregarColumna('tipos_trabajo', 'duracion_min', 'INT UNSIGNED NOT NULL DEFAULT 60')
      await h.agregarColumna('subtipos_trabajo', 'duracion_min', 'INT UNSIGNED NULL DEFAULT NULL')
      await h.agregarColumna('lista_precios', 'minutos', 'INT UNSIGNED NULL DEFAULT NULL')
      for (const t of ['visitas_tecnicas', 'turnos_agendados']) {
        await h.agregarColumna(t, 'hora', 'CHAR(5) NULL DEFAULT NULL', 'franja')
        await h.agregarColumna(t, 'duracion_min', 'INT UNSIGNED NULL DEFAULT NULL', 'hora')
      }
      await db.query(`CREATE TABLE IF NOT EXISTS agenda_bloques (
        id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        tecnico_id  INT UNSIGNED NOT NULL,
        fecha       DATE NOT NULL,
        desde       SMALLINT UNSIGNED NOT NULL,
        hasta       SMALLINT UNSIGNED NOT NULL,
        tipo        ENUM('visita','trabajo') NOT NULL,
        ref_id      INT UNSIGNED NOT NULL,
        KEY idx_ab_tecnico (tecnico_id, fecha),
        KEY idx_ab_ref (tipo, ref_id)
      ) ${TABLAS}`)
      await h.agregarColumna('agenda_bloques', 'avisado', 'TINYINT(1) NOT NULL DEFAULT 0')
      if (await h.tablaExiste('configuracion')) {
        await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES
          ('horario_manana_desde', '08:00', 'Mañana: desde'), ('horario_manana_hasta', '12:00', 'Mañana: hasta'),
          ('horario_tarde_desde', '13:00', 'Tarde: desde'), ('horario_tarde_hasta', '17:00', 'Tarde: hasta'),
          ('duracion_relevamiento', '60', 'Minutos que lleva un relevamiento'),
          ('radio_llegada_metros', '150', 'A cuántos metros de la casa vale la llegada'),
          ('seguimiento_tecnicos', '1', 'Ver la posición de los técnicos en horario de trabajo')`)
      }
    },
  },
  {
    // Lo que ya estaba pedido o agendado de hoy en adelante pasa a ocupar lugar,
    // para que no se encime nada nuevo. Una hora cada uno, en fila por franja.
    id: '2026-12-agenda-relleno',
    descripcion: 'Agenda: ocupar lo que ya estaba agendado',
    unaVez: true,
    async correr(db, h) {
      if (!(await h.tablaExiste('visitas_tecnicas')) || !(await h.tablaExiste('turnos_agendados'))) return
      const [rows] = await db.query(`
        SELECT 'visita' AS tipo, id AS ref_id, tecnico_asignado_id AS tec, DATE_FORMAT(COALESCE(fecha_confirmada, fecha_solicitada), '%Y-%m-%d') AS fecha,
               COALESCE(franja_confirmada, franja) AS franja, 60 AS dur FROM visitas_tecnicas
        WHERE estado IN ('pendiente','confirmada') AND tecnico_asignado_id IS NOT NULL AND COALESCE(fecha_confirmada, fecha_solicitada) >= CURDATE()
        UNION ALL
        SELECT 'trabajo', ta.trabajo_id, ta.tecnico_id, DATE_FORMAT(ta.fecha, '%Y-%m-%d'), ta.franja, LEAST(GREATEST(ROUND(COALESCE(tc.horas_estimadas, 1) * 60), 60), 240)
        FROM turnos_agendados ta JOIN trabajos_cliente tc ON tc.id = ta.trabajo_id
        WHERE ta.estado IN ('agendado','en_curso') AND ta.fecha >= CURDATE()`)
      const usado = {}
      for (const r of rows) {
        const k = `${r.tec}|${r.fecha}|${r.franja}`, ini = (r.franja === 'tarde' ? 780 : 480) + (usado[k] || 0)
        usado[k] = (usado[k] || 0) + Number(r.dur)
        await db.query(`INSERT INTO agenda_bloques (tecnico_id, fecha, desde, hasta, tipo, ref_id) VALUES (?, ?, ?, ?, ?, ?)`,
          [r.tec, r.fecha, ini, Math.min(ini + Number(r.dur), 1439), r.tipo, r.ref_id])
      }
    },
  },
  {
    id: '2026-12-mapa-gps',
    descripcion: 'Mapa: límites de las zonas, ubicación de las casas y llegadas de los técnicos',
    async correr(db, h) {
      await h.agregarColumna('zonas', 'geo', 'LONGTEXT NULL DEFAULT NULL')
      await h.agregarColumna('zonas', 'excluida', 'TINYINT(1) NOT NULL DEFAULT 0')
      await h.agregarColumna('propiedades', 'lat', 'DECIMAL(10,7) NULL DEFAULT NULL')
      await h.agregarColumna('propiedades', 'lng', 'DECIMAL(10,7) NULL DEFAULT NULL')
      await db.query(`CREATE TABLE IF NOT EXISTS ubicacion_tecnicos (
        tecnico_id  INT UNSIGNED NOT NULL PRIMARY KEY,
        lat DECIMAL(10,7) NOT NULL, lng DECIMAL(10,7) NOT NULL,
        precision_m INT UNSIGNED DEFAULT NULL,
        updated_at  DATETIME NOT NULL
      ) ${TABLAS}`)
      await db.query(`CREATE TABLE IF NOT EXISTS marcas_tecnico (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        tipo ENUM('visita','trabajo') NOT NULL,
        ref_id INT UNSIGNED NOT NULL,
        tecnico_id INT UNSIGNED NOT NULL,
        evento ENUM('llegada','salida') NOT NULL,
        fecha DATE NOT NULL,
        lat DECIMAL(10,7) NOT NULL, lng DECIMAL(10,7) NOT NULL,
        precision_m INT UNSIGNED DEFAULT NULL,
        distancia_m INT UNSIGNED DEFAULT NULL,
        en_lugar TINYINT(1) DEFAULT NULL,
        simulada TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_mt_ref (tipo, ref_id), KEY idx_mt_fecha (fecha)
      ) ${TABLAS}`)
    },
  },
  {
    // Planos dibujados en la app (datos) además de los subidos como archivo.
    // El cliente ve solo los que administración le da.
    id: '2026-12-planos-dibujo',
    descripcion: 'Planos: dibujados en la app y visibles cuando administración los da',
    async correr(db, h) {
      await h.permitirNulo('planos', 'archivo_url')
      await h.agregarColumna('planos', 'datos', 'LONGTEXT NULL DEFAULT NULL')
      await h.agregarColumna('planos', 'visible_cliente', 'TINYINT(1) NOT NULL DEFAULT 1')
    },
  },
  {
    // Clientes cargados por administración, con cuenta que se crea después
    id: '2026-12-clientes-sin-cuenta',
    descripcion: 'Clientes: alta desde administración y cuenta por WhatsApp',
    async correr(db, h) {
      await h.agregarColumna('clientes', 'sin_cuenta', 'TINYINT(1) NOT NULL DEFAULT 0')
      await h.agregarColumna('users', 'usuario', 'VARCHAR(60) NULL DEFAULT NULL', 'email')
      await h.agregarColumna('users', 'debe_cambiar_clave', 'TINYINT(1) NOT NULL DEFAULT 0')
      if (!(await h.indiceExiste('users', 'uq_users_usuario'))) await db.query(`ALTER TABLE users ADD UNIQUE KEY uq_users_usuario (usuario)`)
      if (await h.tablaExiste('configuracion')) {
        await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES (?, ?, ?), (?, ?, ?)`, [
          'enlace_app_cliente', 'https://play.google.com/store/apps/details?id=com.nicosox.frontendcliente', 'Enlace para descargar la app de clientes',
          'whatsapp_cuenta', `¡Hola {nombre}! 👋 Te damos la bienvenida a *Soluciones Pisox*.

Ya tenés tu cuenta en nuestra app. Desde ahí podés pedir turnos, ver y aprobar presupuestos, seguir tus trabajos y tener a mano las garantías y los planos de tu casa.

📲 Descargala acá:
{enlace}

👤 Usuario: {usuario}
🔑 Contraseña: {clave}

La contraseña es provisoria: la primera vez que entres te va a pedir que elijas una tuya.

Cualquier duda escribinos por acá. ¡Gracias por elegirnos!`, 'Mensaje de WhatsApp al crear la cuenta de un cliente'])
      }
    },
  },
  {
    // Clientes profesionales (diseñadoras, arquitectos, administradores...):
    // nos contratan para trabajar en las casas de SUS clientes. Cada casa queda
    // asentada para cuál de ellos es.
    id: '2026-12-clientes-profesionales',
    descripcion: 'Clientes profesionales con su propia cartera de clientes',
    async correr(db, h) {
      await h.agregarColumna('clientes', 'profesional', 'TINYINT(1) NOT NULL DEFAULT 0')
      await h.agregarColumna('clientes', 'rubro', 'VARCHAR(80) NULL DEFAULT NULL')
      // Condiciones propias (las pone superadmin). NULL = las generales
      await h.agregarColumna('clientes', 'descuento_mo', 'DECIMAL(5,2) NOT NULL DEFAULT 0')
      await h.agregarColumna('clientes', 'adelanto', 'TINYINT UNSIGNED NULL DEFAULT NULL')
      await h.agregarColumna('clientes', 'anticipacion_min', 'TINYINT UNSIGNED NULL DEFAULT NULL')
      await h.agregarColumna('clientes', 'ver_precios', 'TINYINT(1) NOT NULL DEFAULT 1')
      await db.query(`CREATE TABLE IF NOT EXISTS clientes_finales (
        id             INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        profesional_id INT UNSIGNED NOT NULL,
        nombre         VARCHAR(150) NOT NULL,
        telefono       VARCHAR(30) DEFAULT NULL,
        notas          VARCHAR(500) DEFAULT NULL,
        activo         TINYINT(1) NOT NULL DEFAULT 1,
        created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_cf_prof (profesional_id)
      ) ${TABLAS}`)
      await h.agregarColumna('propiedades', 'cliente_final_id', 'INT UNSIGNED NULL DEFAULT NULL')
      if (!(await h.indiceExiste('propiedades', 'idx_prop_final'))) await db.query(`ALTER TABLE propiedades ADD KEY idx_prop_final (cliente_final_id)`)
    },
  },
  {
    id: '2026-12-calificaciones',
    descripcion: 'Trabajos: calificación del cliente',
    async correr(db, h) {
      await h.agregarColumna('trabajos_cliente', 'puntaje', 'TINYINT UNSIGNED NULL DEFAULT NULL')
      await h.agregarColumna('trabajos_cliente', 'comentario_cliente', 'VARCHAR(500) NULL DEFAULT NULL')
    },
  },
  {
    id: '2026-12-archivos-drive',
    descripcion: 'Archivos: registro de fotos y planos, y conexión con Google Drive',
    async correr(db) {
      await db.query(`CREATE TABLE IF NOT EXISTS archivos (
        nombre     VARCHAR(120) NOT NULL PRIMARY KEY,
        mime       VARCHAR(60) NOT NULL,
        bytes      INT UNSIGNED NOT NULL DEFAULT 0,
        drive_id   VARCHAR(120) DEFAULT NULL,
        carpeta    VARCHAR(80) DEFAULT NULL,
        perdido    TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        subido_at  DATETIME DEFAULT NULL,
        KEY idx_arch_drive (drive_id)
      ) ${TABLAS}`)
      await db.query(`CREATE TABLE IF NOT EXISTS drive_carpetas (
        clave    VARCHAR(80) NOT NULL PRIMARY KEY,
        drive_id VARCHAR(120) NOT NULL,
        nombre   VARCHAR(120) NOT NULL
      ) ${TABLAS}`)
      await db.query(`CREATE TABLE IF NOT EXISTS secretos (
        clave VARCHAR(60) NOT NULL PRIMARY KEY,
        valor TEXT NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ${TABLAS}`)
    },
  },
  {
    id: '2026-12-agenda-inteligente',
    descripcion: 'Agenda: 8 horas por día, viajes, feriados y zona donde vive cada técnico',
    async correr(db, h) {
      await h.agregarColumna('users', 'zona_base_id', 'INT UNSIGNED NULL DEFAULT NULL')
      await h.agregarColumna('agenda_bloques', 'demora_avisada', 'TINYINT(1) NOT NULL DEFAULT 0')
      await db.query(`CREATE TABLE IF NOT EXISTS feriados (
        fecha      DATE NOT NULL PRIMARY KEY,
        nombre     VARCHAR(80) NOT NULL,
        se_trabaja TINYINT(1) NOT NULL DEFAULT 0,
        propio     TINYINT(1) NOT NULL DEFAULT 0
      ) ${TABLAS}`)
      const { asegurarFeriados } = await import('./feriados.js')
      await asegurarFeriados(db)
      await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES
        ('horas_max_dia', '8', 'Horas máximas de trabajo por día y técnico (sin contar Mercado Libre)'),
        ('considerar_viajes', '1', 'Dejar tiempo para ir de una casa a otra'),
        ('velocidad_kmh', '25', 'Velocidad promedio en la ciudad'),
        ('trafico_pico', '40', 'Cuánto más se tarda en hora pico (%)'),
        ('horas_pico', '07:00-09:00, 12:00-14:00, 17:00-20:30', 'Horas pico'),
        ('margen_viaje', '10', 'Minutos de más en cada viaje (estacionar, imprevistos)')`)
    },
  },
  {
    id: '2026-12-tecnico-del-cliente',
    descripcion: 'Clientes: técnico asignado a mano por administración',
    async correr(_db, h) {
      await h.agregarColumna('clientes', 'tecnico_id', 'INT UNSIGNED NULL DEFAULT NULL')
      await h.agregarColumna('clientes', 'tecnico_solo', 'TINYINT(1) NOT NULL DEFAULT 0')
    },
  },
  {
    id: '2026-12-avisos',
    descripcion: 'Avisos con sonido propio y trabajos largos a primera hora',
    async correr(db, h) {
      await h.agregarColumna('users', 'push_canales', 'TINYINT(1) NOT NULL DEFAULT 0')
      await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES
        ('trabajo_largo_horas', '3', 'Desde cuántas horas un trabajo se considera largo (una instalación)'),
        ('trabajo_largo_tope', '60', 'Los largos arrancan a más tardar estos minutos después de empezar la mañana o la tarde')`)
    },
  },
  {
    id: '2026-12-salidas',
    descripcion: 'Aviso de salida y "Estoy yendo" de los técnicos',
    async correr(db) {
      await db.query(`CREATE TABLE IF NOT EXISTS viajes_tecnico (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        tecnico_id INT UNSIGNED NOT NULL,
        tipo ENUM('visita','trabajo') NOT NULL,
        ref_id INT UNSIGNED NOT NULL,
        fecha DATE NOT NULL,
        estado ENUM('avisado','yendo','llego') NOT NULL DEFAULT 'avisado',
        aviso_min SMALLINT NULL, salir_min SMALLINT NULL, yendo_min SMALLINT NULL,
        pos_min SMALLINT NULL, progreso_min SMALLINT NULL, cerca_min SMALLINT NULL,
        dist_m INT UNSIGNED NULL, min_dist_m INT UNSIGNED NULL,
        pregunta_min SMALLINT NULL, motivo VARCHAR(20) NULL, motivo_texto VARCHAR(200) NULL,
        admin_avisado TINYINT(1) NOT NULL DEFAULT 0, tarde_avisado TINYINT(1) NOT NULL DEFAULT 0,
        cliente_avisado TINYINT(1) NOT NULL DEFAULT 0, llego_avisado TINYINT(1) NOT NULL DEFAULT 0,
        UNIQUE KEY uq_viaje (tecnico_id, tipo, ref_id, fecha),
        KEY idx_viaje_fecha (fecha, estado)
      ) ${TABLAS}`)
      await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES
        ('avisar_salida', '1', 'Avisar al técnico a qué hora salir y preguntar si no va'),
        ('llegar_antes', '10', 'Con cuántos minutos de sobra tiene que salir')`)
    },
  },
  {
    id: '2026-12-notas-dia', descripcion: 'Notas del técnico en cada día del calendario',
    async correr(db) {
      await db.query(`CREATE TABLE IF NOT EXISTS notas_dia (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL, fecha DATE NOT NULL,
        tipo VARCHAR(10) NULL, ref_id INT NULL,
        texto VARCHAR(1000) NOT NULL, hecha TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_nota_dia (user_id, fecha)
      ) ${TABLAS}`)
    },
  },
  {
    id: '2026-12-telefono-equipo', descripcion: 'Teléfono de cada persona del equipo',
    async correr(db, h) { await h.agregarColumna('users', 'telefono', 'VARCHAR(30) DEFAULT NULL') },
  },
  {
    id: '2026-12-opiniones', descripcion: 'Encuestas a clientes, ranking y técnicos favoritos',
    async correr(db) {
      await db.query(`CREATE TABLE IF NOT EXISTS calificaciones (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        tipo VARCHAR(10) NOT NULL, ref_id INT UNSIGNED NOT NULL,
        cliente_id INT UNSIGNED NOT NULL, tecnico_id INT UNSIGNED NULL,
        puntaje TINYINT UNSIGNED NULL, comentario VARCHAR(500) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_calif (tipo, ref_id), KEY idx_calif_tec (tecnico_id), KEY idx_calif_cli (cliente_id)
      ) ${TABLAS}`)
      await db.query(`CREATE TABLE IF NOT EXISTS clientes_favoritos (
        cliente_id INT UNSIGNED NOT NULL, tecnico_id INT UNSIGNED NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (cliente_id, tecnico_id), KEY idx_fav_tec (tecnico_id)
      ) ${TABLAS}`)
      // Las estrellas que ya estaban puestas en los trabajos
      await db.query(`INSERT IGNORE INTO calificaciones (tipo, ref_id, cliente_id, tecnico_id, puntaje, comentario)
        SELECT 'trabajo', id, cliente_id, tecnico_id, puntaje, comentario_cliente FROM trabajos_cliente WHERE puntaje IS NOT NULL`)
    },
  },
  {
    id: '2026-12-reasignar', descripcion: 'Reasignar turnos cuando un técnico no puede ir',
    async correr(db, h) {
      await h.asegurarEnum('visitas_tecnicas', 'estado', ['reprogramar'])
      await h.agregarColumna('visitas_tecnicas', 'reprogramar_desde', 'DATETIME NULL DEFAULT NULL')
      await h.agregarColumna('trabajos_cliente', 'reprogramar_desde', 'DATETIME NULL DEFAULT NULL')
      await h.agregarColumna('solicitudes_baja', 'horas_antes', 'DECIMAL(7,1) NULL DEFAULT NULL')
      await h.agregarColumna('solicitudes_baja', 'a_tiempo', 'TINYINT(1) NOT NULL DEFAULT 1')
      await h.agregarColumna('chats', 'trabajo_id', 'INT UNSIGNED NULL DEFAULT NULL')
      // Llegada marcada sin señal de GPS: queda anotada como "sin verificar"
      await db.query(`ALTER TABLE marcas_tecnico MODIFY lat DECIMAL(10,7) NULL, MODIFY lng DECIMAL(10,7) NULL`)
      await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES
        ('aviso_baja_horas', '24', 'Con cuántas horas de anticipación avisa el técnico que no puede ir'),
        ('reasignar_solo', '1', 'Si avisa a tiempo, reasignar sin esperar a administración'),
        ('cambio_cliente_horas', '24', 'Hasta cuántas horas antes el cliente puede cambiar su turno')`)
    },
  },
  {
    id: '2026-12-vencimientos', descripcion: 'Avisos de atrasados y cuándo se hizo cada visita',
    async correr(db, h) {
      await h.agregarColumna('visitas_tecnicas', 'fecha_realizada', 'DATE NULL DEFAULT NULL')   // cuándo se hizo
      await h.agregarColumna('visitas_tecnicas', 'cerrada_el', 'DATE NULL DEFAULT NULL')        // cuándo se cargó en la app
      await db.query(`CREATE TABLE IF NOT EXISTS avisos_diarios (
        user_id INT UNSIGNED NOT NULL, fecha DATE NOT NULL, clase VARCHAR(20) NOT NULL,
        PRIMARY KEY (user_id, fecha, clase)
      ) ${TABLAS}`)
    },
  },
  {
    id: '2026-12-vencimientos-datos', descripcion: 'Cuándo se cargaron las visitas ya realizadas', unaVez: true,
    async correr(db) {
      await db.query(`UPDATE visitas_tecnicas v JOIN (SELECT visita_id, MIN(created_at) AS c FROM relevamientos WHERE estado = 'enviado' GROUP BY visita_id) r ON r.visita_id = v.id
        SET v.cerrada_el = DATE(DATE_SUB(r.c, INTERVAL 3 HOUR)), v.updated_at = v.updated_at WHERE v.estado = 'realizada' AND v.cerrada_el IS NULL`)
    },
  },
  {
    id: '2026-12-firmas-cuenta', descripcion: 'Firma y sello por cuenta, y firmas de cada documento',
    async correr(db, h) {
      const idUser = await h.tipoId('users')
      await db.query(`CREATE TABLE IF NOT EXISTS firmas_cuenta (
        user_id ${idUser} NOT NULL, tipo ENUM('firma','sello') NOT NULL, imagen MEDIUMTEXT NOT NULL, aclaracion VARCHAR(150) DEFAULT NULL, cargo VARCHAR(100) DEFAULT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (user_id, tipo)
      ) ${TABLAS}`)
      await h.agregarFk('firmas_cuenta', 'fk_fc_user', 'user_id', 'users', 'CASCADE')
      // La imagen se guarda una sola vez aunque salga en muchos documentos
      await db.query(`CREATE TABLE IF NOT EXISTS firmas_imagenes (hash CHAR(40) NOT NULL PRIMARY KEY, imagen MEDIUMTEXT NOT NULL) ${TABLAS}`)
      await db.query(`CREATE TABLE IF NOT EXISTS firmas_documento (
        tipo ENUM('plano','presupuesto') NOT NULL, ref_id INT NOT NULL, user_id INT NOT NULL, nombre VARCHAR(150) DEFAULT NULL, cargo VARCHAR(100) DEFAULT NULL,
        firma CHAR(40) DEFAULT NULL, sello CHAR(40) DEFAULT NULL, firmado_el DATETIME NOT NULL, PRIMARY KEY (tipo, ref_id)
      ) ${TABLAS}`)
      await db.query(`CREATE TABLE IF NOT EXISTS conformidades (
        trabajo_id INT NOT NULL PRIMARY KEY, tecnico_id INT DEFAULT NULL, tecnico_nombre VARCHAR(150) DEFAULT NULL, tecnico_firma MEDIUMTEXT DEFAULT NULL,
        cliente_nombre VARCHAR(120) DEFAULT NULL, cliente_documento VARCHAR(30) DEFAULT NULL, cliente_firma MEDIUMTEXT DEFAULT NULL,
        observaciones VARCHAR(500) DEFAULT NULL, sin_firma_motivo VARCHAR(200) DEFAULT NULL, firmado_el DATETIME NOT NULL
      ) ${TABLAS}`)
    },
  },
  {
    id: '2026-12-firmas-cuenta-datos', descripcion: 'La firma y el sello ya cargados pasan a la cuenta de quien los cargó', unaVez: true,
    async correr(db) {
      const [l] = await db.query(`SELECT f.* FROM firma_sello f JOIN users u ON u.id = f.actualizado_por`)
      for (const f of l) {
        const imagen = await aligerar(f.imagen).catch(() => f.imagen)
        await db.query(`INSERT IGNORE INTO firmas_cuenta (user_id, tipo, imagen, aclaracion, cargo) VALUES (?, ?, ?, ?, ?)`, [f.actualizado_por, f.tipo, imagen, f.aclaracion, f.cargo])
        if (imagen !== f.imagen) await db.query(`UPDATE firma_sello SET imagen = ?, updated_at = updated_at WHERE tipo = ?`, [imagen, f.tipo])
      }
    },
  },
  {
    id: '2026-12-pedir-firma', descripcion: 'Recordarle al cliente que falta su firma',
    async correr(db, h) {
      await h.agregarColumna('conformidades', 'firma_avisos', 'SMALLINT UNSIGNED NOT NULL DEFAULT 0')
      await h.agregarColumna('conformidades', 'firma_avisada', 'DATETIME DEFAULT NULL')
    },
  },
  {
    id: '2026-12-cobros', descripcion: 'Cobros: seña, pagos y saldo de cada trabajo',
    async correr(db, h) {
      const idTrab = await h.tipoId('trabajos_cliente')
      await db.query(`CREATE TABLE IF NOT EXISTS pagos (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, trabajo_id ${idTrab} NOT NULL, monto DECIMAL(14,2) NOT NULL, tipo ENUM('sena','pago') NOT NULL DEFAULT 'pago', medio VARCHAR(20) NOT NULL,
        nota VARCHAR(300) DEFAULT NULL, fecha DATE NOT NULL, registrado_por INT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        anulado_el DATETIME DEFAULT NULL, anulado_por INT DEFAULT NULL, anulado_motivo VARCHAR(200) DEFAULT NULL, KEY idx_pagos_trabajo (trabajo_id), KEY idx_pagos_fecha (fecha)
      ) ${TABLAS}`)
      await h.agregarFk('pagos', 'fk_pagos_trabajo', 'trabajo_id', 'trabajos_cliente', 'RESTRICT')
      await h.agregarColumna('trabajos_cliente', 'precio', 'DECIMAL(14,2) DEFAULT NULL')
      await h.agregarColumna('trabajos_cliente', 'cobro_cerrado', 'TINYINT(1) NOT NULL DEFAULT 0')
      await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES ('tecnico_cobra', '0', 'El técnico puede anotar los pagos de sus trabajos')`)
    },
  },
  {
    // De lo terminado antes no hay pagos anotados: si no, todos figurarían debiendo
    id: '2026-12-cobros-anteriores', descripcion: 'Los trabajos ya terminados arrancan con la cuenta cerrada', unaVez: true,
    async correr(db) { await db.query(`UPDATE trabajos_cliente SET cobro_cerrado = 1, updated_at = updated_at WHERE estado = 'completado'`) },
  },
  {
    id: '2026-12-mantenimientos', descripcion: 'Mantenimiento periódico con aviso al cliente',
    async correr(db, h) {
      const idProp = await h.tipoId('propiedades')
      await h.agregarColumna('subtipos_trabajo', 'mantenimiento_meses', 'SMALLINT UNSIGNED DEFAULT NULL', 'garantia_meses')
      await db.query(`CREATE TABLE IF NOT EXISTS mantenimientos (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, clave VARCHAR(80) NOT NULL UNIQUE, trabajo_id INT DEFAULT NULL, propiedad_id ${idProp} NOT NULL, habitacion_id INT DEFAULT NULL, entidad_id INT DEFAULT NULL,
        tipo_trabajo_id INT DEFAULT NULL, subtipo_trabajo_id INT DEFAULT NULL, cada_meses SMALLINT UNSIGNED NOT NULL, ultimo DATE NOT NULL, proximo DATE NOT NULL,
        estado ENUM('activo','agendado','parado') NOT NULL DEFAULT 'activo', avisar_solo TINYINT(1) NOT NULL DEFAULT 1, avisado_el DATE DEFAULT NULL, avisos TINYINT UNSIGNED NOT NULL DEFAULT 0,
        visita_id INT DEFAULT NULL, turno_trabajo_id INT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY idx_mant_prox (estado, proximo), KEY idx_mant_trabajo (trabajo_id)
      ) ${TABLAS}`)
      await h.agregarFk('mantenimientos', 'fk_mant_prop', 'propiedad_id', 'propiedades', 'CASCADE')
    },
  },
  {
    id: '2026-12-mantenimientos-inicial', descripcion: 'Limpiezas y service: sugerir repetir cada 6 meses', unaVez: true,
    async correr(db) { await db.query(`UPDATE subtipos_trabajo SET mantenimiento_meses = 6 WHERE mantenimiento_meses IS NULL AND (nombre LIKE '%limpieza%' OR nombre LIKE '%service%' OR nombre LIKE '%mantenimiento%')`) },
  },
  {
    id: '2026-12-meli-movidos', descripcion: 'Mercado Libre: mover un día fijo por única vez',
    async correr(db, h) {
      const idUser = await h.tipoId('users')
      await db.query(`CREATE TABLE IF NOT EXISTS meli_movidos (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, tecnico_id ${idUser} NOT NULL, fecha DATE NOT NULL, nueva_fecha DATE DEFAULT NULL, motivo VARCHAR(120) DEFAULT NULL,
        creado_por INT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE KEY uq_meli_movido (tecnico_id, fecha), KEY idx_meli_nueva (nueva_fecha)
      ) ${TABLAS}`)
      await h.agregarFk('meli_movidos', 'fk_mm_tec', 'tecnico_id', 'users', 'CASCADE')
    },
  },
  {
    id: '2026-12-equipos', descripcion: 'Quiénes van a cada trabajo, equipos fijos, compras y pagos al equipo',
    async correr(db, h) {
      const [idUser, idTc] = await Promise.all([h.tipoId('users'), h.tipoId('trabajos_cliente')])
      await h.agregarColumna('visitas_tecnicas', 'equipo_manual', 'TINYINT(1) NOT NULL DEFAULT 0')
      await h.agregarColumna('trabajos_cliente', 'equipo_manual', 'TINYINT(1) NOT NULL DEFAULT 0')
      await h.agregarColumna('trabajos_cliente', 'reparto_base', 'DECIMAL(14,2) DEFAULT NULL')
      await h.agregarColumna('trabajos_cliente', 'reparto_manual', 'TINYINT(1) NOT NULL DEFAULT 0')
      await h.agregarColumna('trabajos_cliente', 'reparto_de', `${idUser} DEFAULT NULL`)
      await db.query(`CREATE TABLE IF NOT EXISTS equipo_trabajo (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, tipo ENUM('visita','trabajo') NOT NULL, ref_id INT UNSIGNED NOT NULL, user_id ${idUser} NOT NULL,
        acompana TINYINT(1) NOT NULL DEFAULT 1, porcentaje DECIMAL(5,2) DEFAULT NULL, avisado VARCHAR(20) DEFAULT NULL, agregado_por INT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_equipo (tipo, ref_id, user_id), KEY idx_equipo_user (user_id)
      ) ${TABLAS}`)
      await h.agregarFk('equipo_trabajo', 'fk_et_user', 'user_id', 'users', 'CASCADE')
      await db.query(`CREATE TABLE IF NOT EXISTS equipos_fijos (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, nombre VARCHAR(80) NOT NULL, encargado_id ${idUser} NOT NULL, porcentaje DECIMAL(5,2) DEFAULT NULL,
        en_visitas TINYINT(1) NOT NULL DEFAULT 1, activo TINYINT(1) NOT NULL DEFAULT 1, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, KEY idx_ef_encargado (encargado_id)
      ) ${TABLAS}`)
      await h.agregarFk('equipos_fijos', 'fk_ef_encargado', 'encargado_id', 'users', 'CASCADE')
      await db.query(`CREATE TABLE IF NOT EXISTS equipos_miembros (
        equipo_id INT UNSIGNED NOT NULL, user_id ${idUser} NOT NULL, porcentaje DECIMAL(5,2) DEFAULT NULL, PRIMARY KEY (equipo_id, user_id), KEY idx_em_user (user_id)
      ) ${TABLAS}`)
      await h.agregarFk('equipos_miembros', 'fk_em_equipo', 'equipo_id', 'equipos_fijos', 'CASCADE')
      await h.agregarFk('equipos_miembros', 'fk_em_user', 'user_id', 'users', 'CASCADE')
      await db.query(`CREATE TABLE IF NOT EXISTS gastos_trabajo (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, trabajo_id ${idTc} NOT NULL, user_id ${idUser} NOT NULL, detalle VARCHAR(200) NOT NULL, monto DECIMAL(14,2) NOT NULL, fecha DATE NOT NULL,
        pago ENUM('propio','empresa','cliente') NOT NULL, foto_url VARCHAR(500) DEFAULT NULL, cargado_por INT DEFAULT NULL, anulado_el DATETIME DEFAULT NULL, anulado_por INT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_gt_trabajo (trabajo_id), KEY idx_gt_user (user_id)
      ) ${TABLAS}`)
      await h.agregarFk('gastos_trabajo', 'fk_gt_trabajo', 'trabajo_id', 'trabajos_cliente', 'CASCADE')
      await db.query(`CREATE TABLE IF NOT EXISTS pagos_equipo (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, trabajo_id ${idTc} NOT NULL, user_id ${idUser} NOT NULL, concepto ENUM('parte','compra') NOT NULL DEFAULT 'parte', gasto_id INT UNSIGNED DEFAULT NULL,
        monto DECIMAL(14,2) NOT NULL, medio VARCHAR(20) NOT NULL, fecha DATE NOT NULL, nota VARCHAR(300) DEFAULT NULL, lote VARCHAR(40) NOT NULL, registrado_por INT DEFAULT NULL,
        anulado_el DATETIME DEFAULT NULL, anulado_por INT DEFAULT NULL, anulado_motivo VARCHAR(200) DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_pe_trabajo (trabajo_id), KEY idx_pe_user (user_id, fecha), KEY idx_pe_lote (lote), KEY idx_pe_gasto (gasto_id)
      ) ${TABLAS}`)
      await h.agregarFk('pagos_equipo', 'fk_pe_trabajo', 'trabajo_id', 'trabajos_cliente', 'CASCADE')
      for (const [c, v, d] of [['reparto_jefe_id', '', 'Quién es el jefe para el reparto'], ['reparto_jefe_pct', '60', 'Porcentaje del jefe'], ['reparto_jefe_siempre', '0', 'El jefe cobra su parte aunque no vaya'],
        ['reparto_iva', '1', 'Descontar el IVA antes de repartir'], ['encargado_elige', '0', 'El encargado puede decir con quién va']]) await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES (?, ?, ?)`, [c, v, d])
      // Se lleva la cuenta desde que se estrena: lo de antes ya lo arreglaron entre ustedes
      await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES ('reparto_desde', DATE_FORMAT(DATE_SUB(UTC_TIMESTAMP(), INTERVAL 3 HOUR), '%Y-%m-%d'), 'Desde cuándo se lleva la cuenta del reparto')`)
    },
  },
  {
    id: '2026-12-sueldos', descripcion: 'Sueldos: cómo cobra cada persona del equipo',
    async correr(db, h) {
      const idUser = await h.tipoId('users')
      await db.query(`CREATE TABLE IF NOT EXISTS formas_cobro (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, user_id ${idUser} NOT NULL, desde DATE NOT NULL, forma ENUM('reparto','sueldo') NOT NULL, monto DECIMAL(14,2) DEFAULT NULL,
        cada ENUM('mes','quincena','semana') DEFAULT NULL, con_parte TINYINT(1) NOT NULL DEFAULT 0, nota VARCHAR(200) DEFAULT NULL, creado_por INT DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_forma (user_id, desde)
      ) ${TABLAS}`)
      await h.agregarFk('formas_cobro', 'fk_formascobro_user', 'user_id', 'users', 'CASCADE')
      await db.query(`CREATE TABLE IF NOT EXISTS sueldos_ajustes (
        user_id ${idUser} NOT NULL, periodo VARCHAR(12) NOT NULL, monto DECIMAL(14,2) NOT NULL, nota VARCHAR(200) DEFAULT NULL, creado_por INT DEFAULT NULL, PRIMARY KEY (user_id, periodo)
      ) ${TABLAS}`)
      await h.agregarFk('sueldos_ajustes', 'fk_sueldosajustes_user', 'user_id', 'users', 'CASCADE')
      // Un sueldo se paga sin que haya un trabajo atrás
      await h.permitirNulo('pagos_equipo', 'trabajo_id')
      await h.asegurarEnum('pagos_equipo', 'concepto', ['parte', 'compra', 'sueldo'])
      await h.agregarColumna('pagos_equipo', 'periodo', 'VARCHAR(12) DEFAULT NULL', 'gasto_id')
      for (const [c, v, d] of [['reparto_activo', '1', 'Repartir cada trabajo entre los que van'], ['admin_paga_equipo', '0', 'Administración puede anotar pagos al equipo']]) await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES (?, ?, ?)`, [c, v, d])
    },
  },
  {
    id: '2026-12-auditoria', descripcion: 'Registro de cambios del equipo',
    async correr(db) {
      await db.query(`CREATE TABLE IF NOT EXISTS auditoria (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, user_id INT UNSIGNED NOT NULL, nombre VARCHAR(150) NOT NULL, rol VARCHAR(20) NOT NULL, modulo VARCHAR(20) NOT NULL, accion VARCHAR(130) NOT NULL,
        objeto VARCHAR(260) DEFAULT NULL, ref_tipo VARCHAR(20) DEFAULT NULL, ref_id INT UNSIGNED DEFAULT NULL, cambios MEDIUMTEXT DEFAULT NULL, importante TINYINT(1) NOT NULL DEFAULT 0, creado DATETIME NOT NULL,
        KEY idx_au_user (user_id, id), KEY idx_au_ref (ref_tipo, ref_id), KEY idx_au_creado (creado), KEY idx_au_rol (rol, id)
      ) ${TABLAS}`)
      await db.query(`INSERT IGNORE INTO configuracion (clave, valor, descripcion) VALUES ('avisar_cambios', '1', 'Avisarle al admin general los cambios importantes')`)
    },
  },
  {
    id: '2026-12-respaldos', descripcion: 'Copias de seguridad y pedidos que no se cargan dos veces',
    async correr(db) {
      await db.query(`CREATE TABLE IF NOT EXISTS respaldos (
        id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, fecha DATE NOT NULL, bytes INT UNSIGNED NOT NULL DEFAULT 0, filas INT UNSIGNED NOT NULL DEFAULT 0, drive_id VARCHAR(120) DEFAULT NULL, error VARCHAR(250) DEFAULT NULL, creado DATETIME NOT NULL
      ) ${TABLAS}`)
      await db.query(`CREATE TABLE IF NOT EXISTS pedidos_unicos (
        clave VARCHAR(64) NOT NULL, user_id INT NOT NULL, estado SMALLINT UNSIGNED DEFAULT NULL, respuesta MEDIUMTEXT DEFAULT NULL, creado DATETIME NOT NULL, PRIMARY KEY (clave, user_id), KEY idx_pu_creado (creado)
      ) ${TABLAS}`)
    },
  },
]

export async function correrMigraciones(pool) {
  const db = await pool.getConnection()
  const inicio = Date.now()
  let tengoLock = false
  try {
    const [[lock]] = await db.query(`SELECT GET_LOCK('pisox_migraciones', 60) AS ok`)
    tengoLock = lock?.ok === 1
    if (!tengoLock) {
      console.warn('[migraciones] Otro proceso está actualizando la base; sigo sin migrar.')
      return { ok: false }
    }

    await db.query(`CREATE TABLE IF NOT EXISTS schema_migraciones (
      id VARCHAR(100) NOT NULL PRIMARY KEY,
      descripcion VARCHAR(255) DEFAULT NULL,
      aplicada_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ${TABLAS}`)
    const [hechas] = await db.query(`SELECT id FROM schema_migraciones`)
    const yaHechas = new Set(hechas.map(r => r.id))

    const h = crearHelpers(db)
    let errores = 0
    for (const paso of PASOS) {
      // Los rellenos de datos corren una sola vez; los de estructura se
      // revisan siempre (son baratos y arreglan una base que quedó a medias).
      if (paso.unaVez && yaHechas.has(paso.id)) continue
      try {
        await paso.correr(db, h)
        if (!yaHechas.has(paso.id)) {
          await db.query(`INSERT IGNORE INTO schema_migraciones (id, descripcion) VALUES (?, ?)`, [paso.id, paso.descripcion])
          console.log(`[migraciones] ✅ ${paso.descripcion}`)
        }
      } catch (e) {
        errores++
        console.error(`[migraciones] ❌ ${paso.descripcion} (${paso.id}): ${e.message}`)
      }
    }
    console.log(`[migraciones] Base al día en ${Date.now() - inicio} ms${errores ? ` — ${errores} paso(s) con error, revisá el log` : ''}`)
    return { ok: errores === 0 }
  } catch (e) {
    console.error('[migraciones] ❌ No se pudo revisar la base:', e.message)
    return { ok: false }
  } finally {
    if (tengoLock) await db.query(`SELECT RELEASE_LOCK('pisox_migraciones')`).catch(() => {})
    db.release()
  }
}
