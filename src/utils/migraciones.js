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
