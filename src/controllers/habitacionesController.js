// src/controllers/habitacionesController.js
// Habitaciones de cada lugar del cliente (dormitorio, cocina, local, oficina...).
// Las crea y edita el cliente; el equipo de Pisox también puede (por ejemplo
// el técnico durante el relevamiento, si falta alguna).
import pool from '../utils/db.js'
import { propiedadAccesible, prepararTrabajo, esAdmin, jsonArray } from '../utils/garantia.js'

export const TIPOS_HABITACION = [
  'dormitorio', 'living', 'comedor', 'cocina', 'bano', 'lavadero', 'patio',
  'garage', 'oficina', 'local', 'deposito', 'quincho', 'pasillo', 'terraza',
  'tablero', 'exterior', 'otro',
]

function limpiarTipo(tipo) {
  const t = String(tipo || '').trim().toLowerCase()
  return TIPOS_HABITACION.includes(t) ? t : 'otro'
}

async function habitacionAccesible(id, user) {
  const [[hab]] = await pool.execute(
    `SELECT h.* FROM habitaciones h WHERE h.id = ? AND h.activo = 1`, [id]
  )
  if (!hab) return { hab: null, prop: null }
  const prop = await propiedadAccesible(pool, hab.propiedad_id, user)
  return { hab: prop ? hab : null, prop }
}

// GET /api/habitaciones?propiedad_id=X — con cuántos equipos/trabajos tiene cada una
export async function listHabitaciones(req, res) {
  const prop = await propiedadAccesible(pool, req.query.propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })

  const [rows] = await pool.execute(
    `SELECT h.*,
            (SELECT COUNT(*) FROM entidades e WHERE e.habitacion_id = h.id AND e.activo = 1) AS equipos,
            (SELECT COUNT(*) FROM trabajos_cliente tc WHERE tc.habitacion_id = h.id AND tc.estado <> 'cancelado') AS trabajos,
            (SELECT COUNT(*) FROM trabajos_cliente tc WHERE tc.habitacion_id = h.id AND tc.estado = 'completado'
               AND tc.garantia_hasta IS NOT NULL AND tc.garantia_hasta >= CURDATE()) AS garantias_vigentes
     FROM habitaciones h
     WHERE h.propiedad_id = ? AND h.activo = 1
     ORDER BY h.orden, h.nombre`,
    [prop.id]
  )
  res.json(rows)
}

// GET /api/habitaciones/:id — la habitación con sus equipos y trabajos, por categoría
export async function getHabitacion(req, res) {
  const { hab, prop } = await habitacionAccesible(req.params.id, req.user)
  if (!hab) return res.status(404).json({ error: 'Habitación no encontrada' })

  const [equipos] = await pool.execute(
    `SELECT e.*, tt.nombre AS tipo_trabajo, tt.icono, st.nombre AS subtipo_trabajo
     FROM entidades e
     LEFT JOIN tipos_trabajo tt ON tt.id = e.tipo_trabajo_id
     LEFT JOIN subtipos_trabajo st ON st.id = e.subtipo_trabajo_id
     WHERE e.habitacion_id = ? AND e.activo = 1
     ORDER BY e.nombre`,
    [hab.id]
  )
  equipos.forEach(e => { e.datos_tecnicos = jsonArray(e.datos_tecnicos) })

  const [trabajos] = await pool.execute(
    `SELECT tc.id, tc.titulo, tc.descripcion, tc.estado, tc.fecha_inicio, tc.fecha_fin,
            tc.garantia_meses, tc.garantia_hasta, tc.foto_portada_url, tc.entidad_id,
            tc.tipo_trabajo_id, tt.nombre AS tipo_trabajo, tt.icono,
            st.nombre AS subtipo_trabajo, e.nombre AS entidad_nombre,
            u.nombre AS tecnico_nombre
     FROM trabajos_cliente tc
     LEFT JOIN tipos_trabajo tt ON tt.id = tc.tipo_trabajo_id
     LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
     LEFT JOIN entidades e ON e.id = tc.entidad_id
     LEFT JOIN users u ON u.id = tc.tecnico_id
     WHERE tc.habitacion_id = ? AND tc.estado <> 'cancelado'
     ORDER BY COALESCE(tc.fecha_fin, tc.created_at) DESC`,
    [hab.id]
  )
  trabajos.forEach(prepararTrabajo)

  const [planos] = await pool.execute(
    `SELECT id, titulo, tipo, archivo_url, es_pdf, created_at
     FROM planos WHERE habitacion_id = ? AND activo = 1 ORDER BY created_at DESC`,
    [hab.id]
  ).catch(() => [[]])

  // Agrupar por categoría (tipo de trabajo): aire, eléctrica, pintura...
  const categorias = new Map()
  const categoriaDe = (id, nombre, icono) => {
    const clave = id || 0
    if (!categorias.has(clave)) {
      categorias.set(clave, {
        tipo_trabajo_id: id || null,
        nombre: nombre || 'Otros',
        icono: icono || 'construct-outline',
        equipos: [], trabajos: [],
      })
    }
    return categorias.get(clave)
  }
  equipos.forEach(e => categoriaDe(e.tipo_trabajo_id, e.tipo_trabajo, e.icono).equipos.push(e))
  trabajos.forEach(t => categoriaDe(t.tipo_trabajo_id, t.tipo_trabajo, t.icono).trabajos.push(t))

  res.json({
    ...hab,
    propiedad: { id: prop.id, nombre: prop.nombre, tipo: prop.tipo, direccion: prop.direccion },
    equipos,
    trabajos,
    planos,
    categorias: [...categorias.values()],
  })
}

// POST /api/habitaciones { propiedad_id, nombre, tipo?, piso?, notas? }
export async function createHabitacion(req, res) {
  const { propiedad_id, nombre, tipo, piso, notas } = req.body
  const prop = await propiedadAccesible(pool, propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })
  if (!String(nombre || '').trim()) return res.status(400).json({ error: 'Poné un nombre para la habitación' })

  const [[{ maxOrden }]] = await pool.execute(
    `SELECT COALESCE(MAX(orden), 0) AS maxOrden FROM habitaciones WHERE propiedad_id = ?`, [prop.id]
  )
  const [r] = await pool.execute(
    `INSERT INTO habitaciones (propiedad_id, nombre, tipo, piso, notas, orden)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [prop.id, String(nombre).trim().slice(0, 100), limpiarTipo(tipo),
     piso ? String(piso).trim().slice(0, 30) : null,
     notas ? String(notas).trim().slice(0, 255) : null, maxOrden + 1]
  )
  res.status(201).json({ id: r.insertId, ok: true })
}

// POST /api/habitaciones/lote { propiedad_id, habitaciones: [{ nombre, tipo }] }
// Para agregar de una las habitaciones sugeridas al crear el lugar.
export async function createHabitacionesLote(req, res) {
  const { propiedad_id, habitaciones } = req.body
  const prop = await propiedadAccesible(pool, propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })
  const lista = (Array.isArray(habitaciones) ? habitaciones : [])
    .map(h => ({ nombre: String(h?.nombre || '').trim().slice(0, 100), tipo: limpiarTipo(h?.tipo) }))
    .filter(h => h.nombre)
    .slice(0, 60)
  if (!lista.length) return res.json({ ok: true, creadas: 0 })

  const [[{ maxOrden }]] = await pool.execute(
    `SELECT COALESCE(MAX(orden), 0) AS maxOrden FROM habitaciones WHERE propiedad_id = ?`, [prop.id]
  )
  let orden = maxOrden
  for (const h of lista) {
    orden += 1
    await pool.execute(
      `INSERT INTO habitaciones (propiedad_id, nombre, tipo, orden) VALUES (?, ?, ?, ?)`,
      [prop.id, h.nombre, h.tipo, orden]
    )
  }
  res.status(201).json({ ok: true, creadas: lista.length })
}

// PUT /api/habitaciones/:id
export async function updateHabitacion(req, res) {
  const { hab } = await habitacionAccesible(req.params.id, req.user)
  if (!hab) return res.status(404).json({ error: 'Habitación no encontrada' })
  const { nombre, tipo, piso, notas } = req.body

  await pool.execute(
    `UPDATE habitaciones SET nombre = ?, tipo = ?, piso = ?, notas = ? WHERE id = ?`,
    [
      String(nombre || hab.nombre).trim().slice(0, 100),
      tipo ? limpiarTipo(tipo) : hab.tipo,
      piso === undefined ? hab.piso : (piso ? String(piso).trim().slice(0, 30) : null),
      notas === undefined ? hab.notas : (notas ? String(notas).trim().slice(0, 255) : null),
      hab.id,
    ]
  )
  // Mantener el texto viejo de los equipos al día (lo usan pantallas anteriores)
  if (nombre && String(nombre).trim() !== hab.nombre) {
    await pool.execute(`UPDATE entidades SET habitacion = ? WHERE habitacion_id = ?`, [String(nombre).trim(), hab.id])
  }
  res.json({ ok: true })
}

// DELETE /api/habitaciones/:id — se oculta, no se borra: los trabajos y
// garantías hechos ahí tienen que seguir existiendo.
export async function deleteHabitacion(req, res) {
  const { hab, prop } = await habitacionAccesible(req.params.id, req.user)
  if (!hab) return res.status(404).json({ error: 'Habitación no encontrada' })
  if (req.user.rol !== 'user' && !esAdmin(req.user)) {
    return res.status(403).json({ error: 'Solo el cliente o un admin pueden quitar habitaciones' })
  }
  if (req.user.rol === 'user' && prop.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  await pool.execute(`UPDATE habitaciones SET activo = 0 WHERE id = ?`, [hab.id])
  res.json({ ok: true })
}
