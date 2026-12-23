// src/controllers/preciosController.js — lista de precios (la edita superadmin)
import pool from '../utils/db.js'

function leer(b) {
  const nombre = String(b.nombre || '').trim().slice(0, 150)
  const precio = Number(b.precio)
  if (!nombre) return { error: 'El nombre es obligatorio' }
  if (!Number.isFinite(precio) || precio < 0 || precio > 9999999999) return { error: 'Precio inválido' }
  return {
    clase: b.clase === 'material' ? 'material' : 'mano_obra',
    tipo: Number(b.tipo_trabajo_id) || null,
    nombre, precio,
    unidad: String(b.unidad || 'unidad').trim().slice(0, 20) || 'unidad',
    minutos: Number(b.minutos) > 0 ? Math.min(Math.round(Number(b.minutos)), 5940) : null,
    activo: b.activo === undefined ? 1 : (b.activo ? 1 : 0),
  }
}

// GET /api/precios — técnicos y relevadores ven qué hay, sin los importes
export async function listar(req, res) {
  const admin = ['admin', 'superadmin'].includes(req.user.rol)
  const todos = req.user.rol === 'superadmin' && req.query.todos === '1'
  const [rows] = await pool.query(
    `SELECT lp.id, lp.clase, lp.tipo_trabajo_id, lp.nombre, lp.unidad, lp.minutos, lp.activo,
            ${admin ? 'lp.precio,' : ''} tt.nombre AS rubro
     FROM lista_precios lp LEFT JOIN tipos_trabajo tt ON tt.id = lp.tipo_trabajo_id
     ${todos ? '' : 'WHERE lp.activo = 1'}
     ORDER BY tt.nombre, lp.clase, lp.nombre`)
  res.json(rows)
}

export async function crear(req, res) {
  const d = leer(req.body)
  if (d.error) return res.status(400).json(d)
  const [r] = await pool.execute(
    `INSERT INTO lista_precios (clase, tipo_trabajo_id, nombre, unidad, precio, minutos, activo) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [d.clase, d.tipo, d.nombre, d.unidad, d.precio, d.minutos, d.activo])
  res.status(201).json({ id: r.insertId })
}

export async function actualizar(req, res) {
  const d = leer(req.body)
  if (d.error) return res.status(400).json(d)
  const [r] = await pool.execute(
    `UPDATE lista_precios SET clase=?, tipo_trabajo_id=?, nombre=?, unidad=?, precio=?, minutos=?, activo=? WHERE id=?`,
    [d.clase, d.tipo, d.nombre, d.unidad, d.precio, d.minutos, d.activo, req.params.id])
  if (!r.affectedRows) return res.status(404).json({ error: 'No encontrado' })
  res.json({ ok: true })
}

// POST /api/precios/aumento { porcentaje, tipo_trabajo_id?, clase? }
export async function aumentar(req, res) {
  const pct = Number(req.body.porcentaje)
  if (!Number.isFinite(pct) || pct === 0 || pct < -90 || pct > 500) return res.status(400).json({ error: 'Porcentaje inválido' })
  let sql = 'UPDATE lista_precios SET precio = ROUND(precio * ?, 2) WHERE activo = 1'
  const params = [1 + pct / 100]
  if (Number(req.body.tipo_trabajo_id)) { sql += ' AND tipo_trabajo_id = ?'; params.push(Number(req.body.tipo_trabajo_id)) }
  if (['mano_obra', 'material'].includes(req.body.clase)) { sql += ' AND clase = ?'; params.push(req.body.clase) }
  const [r] = await pool.execute(sql, params)
  res.json({ ok: true, actualizados: r.affectedRows })
}

export async function eliminar(req, res) {
  await pool.execute('DELETE FROM lista_precios WHERE id = ?', [req.params.id])
  res.json({ ok: true })
}
