// src/controllers/entidadesController.js
// Equipos y elementos de cada habitación (ej: "Aire Samsung 3000 frigorías").
// Los carga el técnico (foto y datos técnicos); el cliente los ve.
import crypto from 'crypto'
import pool from '../utils/db.js'
import { propiedadAccesible, prepararTrabajo, jsonArray } from '../utils/garantia.js'

const API_URL    = process.env.API_URL || ''
const UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads'
// Lo que va impreso en el QR: un enlace de la app del cliente (no una página
// web). Las dos apps lo leen con su escáner; con la cámara del celular abre la
// app del cliente si está instalada.
const QR_ESQUEMA = process.env.APP_CLIENTE_ESQUEMA || 'frontendcliente'
// Sin letras que se confunden (0/O, 1/l/I) por si alguna vez hay que tipearlo
const QR_ALFABETO = '23456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ'
const QR_TOKEN_RE = /^[2-9a-km-zA-HJ-NP-Z]{10}$/

function nuevoToken() {
  const bytes = crypto.randomBytes(10)
  return Array.from(bytes, b => QR_ALFABETO[b % QR_ALFABETO.length]).join('')
}

function datosLimpios(datos) {
  return jsonArray(datos)
    .filter(d => d && (d.etiqueta || d.valor))
    .map(d => ({ etiqueta: String(d.etiqueta || '').slice(0, 60), valor: String(d.valor || '').slice(0, 200) }))
    .slice(0, 40)
}

// La habitación tiene que ser del mismo lugar; devuelve { id, nombre } o null
async function habitacionDelLugar(habitacionId, propiedadId) {
  if (!habitacionId) return null
  const [[h]] = await pool.execute(
    `SELECT id, nombre FROM habitaciones WHERE id = ? AND propiedad_id = ? AND activo = 1`,
    [habitacionId, propiedadId]
  )
  return h || null
}

// POST /api/entidades/upload-foto — foto de perfil de la entidad
export async function uploadFotoEntidad(req, res) {
  if (!req.file) return res.status(400).json({ error: 'No se recibió ninguna imagen' })
  const url = `${API_URL}/${UPLOAD_DIR}/${req.file.filename}`
  res.json({ url })
}

// GET /api/entidades?propiedad_id=X[&habitacion_id=Y]
export async function listEntidades(req, res) {
  const prop = await propiedadAccesible(pool, req.query.propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })

  const params = [prop.id]
  let filtro = ''
  if (req.query.habitacion_id) { filtro = ' AND e.habitacion_id = ?'; params.push(req.query.habitacion_id) }

  const [rows] = await pool.execute(
    `SELECT e.*, COALESCE(h.nombre, e.habitacion) AS habitacion,
            tt.nombre AS tipo_trabajo, tt.icono, st.nombre AS subtipo_trabajo
     FROM entidades e
     LEFT JOIN habitaciones h ON h.id = e.habitacion_id
     LEFT JOIN tipos_trabajo tt ON tt.id = e.tipo_trabajo_id
     LEFT JOIN subtipos_trabajo st ON st.id = e.subtipo_trabajo_id
     WHERE e.propiedad_id = ? AND e.activo = 1${filtro}
     ORDER BY habitacion, e.nombre`,
    params
  )
  rows.forEach(r => { r.datos_tecnicos = jsonArray(r.datos_tecnicos) })
  res.json(rows)
}

// GET /api/entidades/:id — con el historial de trabajos y su garantía
export async function getEntidad(req, res) {
  const [[ent]] = await pool.execute(
    `SELECT e.*, COALESCE(h.nombre, e.habitacion) AS habitacion,
            tt.nombre AS tipo_trabajo, tt.icono, st.nombre AS subtipo_trabajo,
            p.nombre AS propiedad_nombre
     FROM entidades e
     JOIN propiedades p ON p.id = e.propiedad_id
     LEFT JOIN habitaciones h ON h.id = e.habitacion_id
     LEFT JOIN tipos_trabajo tt ON tt.id = e.tipo_trabajo_id
     LEFT JOIN subtipos_trabajo st ON st.id = e.subtipo_trabajo_id
     WHERE e.id = ?`,
    [req.params.id]
  )
  if (!ent) return res.status(404).json({ error: 'No encontrado' })
  const prop = await propiedadAccesible(pool, ent.propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'No encontrado' })
  ent.datos_tecnicos = jsonArray(ent.datos_tecnicos)

  const [historial] = await pool.execute(
    `SELECT tc.id, tc.titulo, tc.descripcion, tc.fecha_inicio, tc.fecha_fin,
            tc.garantia_meses, tc.garantia_hasta, tc.estado, tc.foto_portada_url,
            st.nombre AS subtipo_trabajo, u.nombre AS tecnico_nombre
     FROM trabajos_cliente tc
     LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
     LEFT JOIN users u ON u.id = tc.tecnico_id
     WHERE tc.entidad_id = ? AND tc.estado <> 'cancelado'
     ORDER BY COALESCE(tc.fecha_fin, tc.created_at) DESC`,
    [req.params.id]
  )
  ent.historial = historial.map(prepararTrabajo)
  res.json(ent)
}

// POST /api/entidades — la crea el técnico durante el relevamiento
export async function createEntidad(req, res) {
  const {
    propiedad_id, habitacion_id, nombre, habitacion,
    tipo_trabajo_id, subtipo_trabajo_id,
    foto_perfil_url, datos_tecnicos,
  } = req.body

  if (!propiedad_id || !String(nombre || '').trim()) {
    return res.status(400).json({ error: 'propiedad_id y nombre son requeridos' })
  }
  const hab = await habitacionDelLugar(habitacion_id, propiedad_id)
  if (habitacion_id && !hab) return res.status(400).json({ error: 'La habitación no es de ese lugar' })
  if (!hab && !String(habitacion || '').trim()) {
    return res.status(400).json({ error: 'Elegí en qué habitación está' })
  }

  const [r] = await pool.execute(
    `INSERT INTO entidades
      (propiedad_id, habitacion_id, nombre, habitacion, tipo_trabajo_id, subtipo_trabajo_id, foto_perfil_url, datos_tecnicos)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      propiedad_id, hab?.id || null, String(nombre).trim().slice(0, 150),
      hab?.nombre || String(habitacion).trim().slice(0, 100),
      tipo_trabajo_id || null, subtipo_trabajo_id || null,
      foto_perfil_url || null,
      JSON.stringify(datosLimpios(datos_tecnicos)),
    ]
  )

  res.status(201).json({ id: r.insertId, ok: true })
}

// PUT /api/entidades/:id
export async function updateEntidad(req, res) {
  const {
    nombre, habitacion_id, tipo_trabajo_id, subtipo_trabajo_id,
    foto_perfil_url, datos_tecnicos,
  } = req.body

  const [[ent]] = await pool.execute(`SELECT * FROM entidades WHERE id = ?`, [req.params.id])
  if (!ent) return res.status(404).json({ error: 'No encontrado' })

  let hab = null
  if (habitacion_id) {
    hab = await habitacionDelLugar(habitacion_id, ent.propiedad_id)
    if (!hab) return res.status(400).json({ error: 'La habitación no es de ese lugar' })
  }

  await pool.execute(
    `UPDATE entidades SET
       nombre=?, habitacion_id=?, habitacion=?, tipo_trabajo_id=?, subtipo_trabajo_id=?,
       foto_perfil_url=?, datos_tecnicos=?
     WHERE id=?`,
    [
      nombre ? String(nombre).trim().slice(0, 150) : ent.nombre,
      hab ? hab.id : ent.habitacion_id,
      hab ? hab.nombre : ent.habitacion,
      tipo_trabajo_id || ent.tipo_trabajo_id,
      subtipo_trabajo_id || ent.subtipo_trabajo_id,
      foto_perfil_url || ent.foto_perfil_url,
      datos_tecnicos ? JSON.stringify(datosLimpios(datos_tecnicos)) : ent.datos_tecnicos,
      req.params.id,
    ]
  )

  res.json({ ok: true })
}

// DELETE /api/entidades/:id — soft delete (no perder el historial de trabajos)
export async function deleteEntidad(req, res) {
  await pool.execute(`UPDATE entidades SET activo = 0 WHERE id = ?`, [req.params.id])
  res.json({ ok: true })
}

// ── Etiquetas con QR (dic 2026) ─────────────────────────────────────────────
// POST /api/entidades/:id/qr — staff: devuelve (y crea si falta) el código de
// la etiqueta. La imagen de la etiqueta la arma la app del técnico.
export async function qrEntidad(req, res) {
  const [[ent]] = await pool.execute(`SELECT id, qr_token FROM entidades WHERE id = ? AND activo = 1`, [req.params.id])
  if (!ent) return res.status(404).json({ error: 'No encontrado' })
  let token = ent.qr_token
  for (let intento = 0; !token && intento < 5; intento++) {
    const t = nuevoToken()
    try {
      const [r] = await pool.execute(`UPDATE entidades SET qr_token = ? WHERE id = ? AND qr_token IS NULL`, [t, ent.id])
      if (r.affectedRows) token = t
      else token = (await pool.execute(`SELECT qr_token FROM entidades WHERE id = ?`, [ent.id]))[0][0]?.qr_token
    } catch (e) {
      if (e.code !== 'ER_DUP_ENTRY') throw e   // otro elemento ya tenía ese código: probar otro
    }
  }
  if (!token) return res.status(500).json({ error: 'No se pudo generar el código' })
  res.json({ token, codigo: `${QR_ESQUEMA}://e/${token}` })
}

// GET /api/entidades/qr/:token — al escanear: devuelve el id del elemento si
// quien escanea es staff o el dueño del lugar. Si no, 404 (no revela nada).
export async function buscarPorQR(req, res) {
  const token = String(req.params.token || '')
  if (!QR_TOKEN_RE.test(token)) return res.status(404).json({ error: 'Etiqueta no encontrada' })
  const [[ent]] = await pool.execute(`SELECT id, propiedad_id FROM entidades WHERE qr_token = ? AND activo = 1`, [token])
  if (!ent) return res.status(404).json({ error: 'Etiqueta no encontrada' })
  const prop = await propiedadAccesible(pool, ent.propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'Etiqueta no encontrada' })
  res.json({ id: ent.id })
}
