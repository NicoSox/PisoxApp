// src/controllers/mantenimientosController.js
import pool from '../utils/db.js'
import { ahora, sumarDias, esFecha } from '../utils/agenda.js'
import { sumarMeses } from '../utils/garantia.js'
import { SQL_MANT, queEs, programar, avisar } from '../utils/mantenimiento.js'

const esAdmin = (u) => ['admin', 'superadmin'].includes(u.rol)
const listo = (m) => ({ ...m, sin_app: !!m.sin_app, que: queEs(m) })
async function buscar(req) {
  const [[m]] = await pool.query(`${SQL_MANT} WHERE m.id = ?`, [Number(req.params.id) || 0])
  return m && (esAdmin(req.user) || m.user_id === req.user.id) ? m : null
}

// GET /api/mantenimientos — administración: todos · cliente: los suyos
export async function listar(req, res) {
  const suyo = !esAdmin(req.user)
  const [l] = await pool.query(`${SQL_MANT} WHERE p.activo = 1 ${suyo ? `AND u.id = ? AND m.estado <> 'parado'` : ''} ORDER BY m.estado = 'parado', m.proximo, m.id`, suyo ? [req.user.id] : [])
  res.json({ hoy: ahora().fecha, lista: l.map(listo) })
}
export async function detalle(req, res) {
  const m = await buscar(req)
  if (!m) return res.status(404).json({ error: 'No encontrado' })
  res.json(listo(m))
}
// POST /api/mantenimientos { trabajo_id, cada_meses } — a mano, para cualquier trabajo terminado
export async function crear(req, res) {
  const cada = Math.round(Number(req.body.cada_meses))
  if (!(cada >= 1 && cada <= 60)) return res.status(400).json({ error: 'Elegí cada cuántos meses (1 a 60)' })
  const proximo = await programar(Number(req.body.trabajo_id) || 0, cada)
  if (!proximo) return res.status(400).json({ error: 'El trabajo tiene que estar terminado' })
  res.status(201).json({ ok: true, proximo })
}
// PUT /api/mantenimientos/:id — administración { cada_meses?, proximo?, parado? } · cliente { posponer: true } | { parado: true }
export async function cambiar(req, res) {
  const m = await buscar(req)
  if (!m) return res.status(404).json({ error: 'No encontrado' })
  const hoy = ahora().fecha, b = req.body
  if (b.posponer) {
    const base = m.proximo > hoy ? m.proximo : hoy
    await pool.query(`UPDATE mantenimientos SET proximo = ?, avisado_el = NULL, avisos = 0, estado = 'activo', avisar_solo = 1 WHERE id = ?`, [sumarDias(base, 30), m.id])
  } else if (b.parado !== undefined) {
    // Al reactivar uno viejo no se le escribe en el acto: vuelve a contar desde hoy si ya se pasó
    await pool.query(`UPDATE mantenimientos SET estado = ?, proximo = IF(? AND proximo < ?, ?, proximo), avisado_el = NULL, avisos = 0 WHERE id = ?`, [b.parado ? 'parado' : 'activo', b.parado ? 0 : 1, hoy, hoy, m.id])
  } else if (esAdmin(req.user)) {
    const cada = b.cada_meses === undefined ? m.cada_meses : Math.round(Number(b.cada_meses))
    if (!(cada >= 1 && cada <= 60)) return res.status(400).json({ error: 'Elegí cada cuántos meses (1 a 60)' })
    if (b.proximo !== undefined && !esFecha(b.proximo)) return res.status(400).json({ error: 'Fecha inválida' })
    const proximo = b.proximo || (cada !== m.cada_meses ? sumarMeses(m.ultimo, cada) : m.proximo)
    await pool.query(`UPDATE mantenimientos SET cada_meses = ?, proximo = ?, avisado_el = NULL, avisos = 0, avisar_solo = IF(? > ?, 1, avisar_solo) WHERE id = ?`, [cada, proximo, proximo, hoy, m.id])
  } else return res.status(400).json({ error: 'Nada para cambiar' })
  const [[x]] = await pool.query(`${SQL_MANT} WHERE m.id = ?`, [m.id])
  res.json(listo(x))
}
// POST /api/mantenimientos/:id/avisar — administración, ahora mismo
export async function avisarYa(req, res) {
  const m = await buscar(req)
  if (!m) return res.status(404).json({ error: 'No encontrado' })
  if (m.estado !== 'activo') return res.status(400).json({ error: 'Ese mantenimiento ya está agendado o pausado' })
  if (m.avisado_el === ahora().fecha) return res.status(400).json({ error: 'Ya se le avisó hoy' })
  await avisar(m, req.user)
  res.json({ ok: true, sin_app: !!m.sin_app })
}
