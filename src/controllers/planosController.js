// src/controllers/planosController.js
// Planos de un lugar (sobre todo el eléctrico). Los sube el equipo de Pisox:
// cuando se hace una instalación eléctrica se entrega el plano de lo hecho, o
// cuando el cliente encarga el plano como servicio aparte.
import fs from 'fs'
import pool from '../utils/db.js'
import { propiedadAccesible, esStaff, esAdmin } from '../utils/garantia.js'
import { notificar } from '../services/pushService.js'

const API_URL    = process.env.API_URL || ''
const UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads'

// GET /api/planos?propiedad_id=X
export async function listPlanos(req, res) {
  const prop = await propiedadAccesible(pool, req.query.propiedad_id, req.user)
  if (!prop) return res.status(404).json({ error: 'Lugar no encontrado' })
  const [rows] = await pool.execute(
    `SELECT pl.*, h.nombre AS habitacion_nombre, tc.titulo AS trabajo_titulo, u.nombre AS subido_por_nombre
     FROM planos pl
     LEFT JOIN habitaciones h ON h.id = pl.habitacion_id
     LEFT JOIN trabajos_cliente tc ON tc.id = pl.trabajo_id
     LEFT JOIN users u ON u.id = pl.subido_por
     WHERE pl.propiedad_id = ? AND pl.activo = 1
     ORDER BY pl.created_at DESC`,
    [prop.id]
  )
  res.json(rows)
}

// POST /api/planos (multipart: archivo + propiedad_id, titulo, tipo?, habitacion_id?, trabajo_id?, notas?)
export async function createPlano(req, res) {
  if (!esStaff(req.user)) return res.status(403).json({ error: 'Solo el equipo de Pisox sube planos' })
  if (!req.file) return res.status(400).json({ error: 'No se recibió el archivo del plano' })

  const borrarArchivo = () => fs.promises.unlink(req.file.path).catch(() => {})
  const { propiedad_id, titulo, tipo, habitacion_id, trabajo_id, notas } = req.body
  let propiedadId = Number(propiedad_id) || null

  // Si viene desde un trabajo, el lugar sale del trabajo
  if (!propiedadId && trabajo_id) {
    const [[tc]] = await pool.execute(`SELECT propiedad_id FROM trabajos_cliente WHERE id = ?`, [trabajo_id])
    propiedadId = tc?.propiedad_id || null
  }
  const prop = await propiedadAccesible(pool, propiedadId, req.user)
  if (!prop) { await borrarArchivo(); return res.status(404).json({ error: 'Lugar no encontrado' }) }

  const esPdf = req.file.mimetype === 'application/pdf' ? 1 : 0
  const url = `${API_URL}/${UPLOAD_DIR}/${req.file.filename}`
  const [r] = await pool.execute(
    `INSERT INTO planos (propiedad_id, habitacion_id, trabajo_id, tipo, titulo, archivo_url, es_pdf, notas, subido_por)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      prop.id, Number(habitacion_id) || null, Number(trabajo_id) || null,
      String(tipo || 'electrico').slice(0, 30),
      String(titulo || 'Plano eléctrico').trim().slice(0, 150),
      url, esPdf, notas ? String(notas) : null, req.user.id,
    ]
  )

  await notificar(
    prop.user_id,
    'Nuevo plano disponible',
    `Ya podés ver el plano de "${prop.nombre}" en la app.`,
    'plano',
    r.insertId
  ).catch(() => {})

  res.status(201).json({ id: r.insertId, url, ok: true })
}

// DELETE /api/planos/:id — se oculta (admin)
export async function deletePlano(req, res) {
  if (!esAdmin(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  await pool.execute(`UPDATE planos SET activo = 0 WHERE id = ?`, [req.params.id])
  res.json({ ok: true })
}
