// src/routes/auditoria.js — ver el registro de cambios. Solo superadmin, y solo leer.
import { Router } from 'express'
import pool from '../utils/db.js'
import { requireRole } from '../middlewares/auth.js'
import { MODULOS } from '../middlewares/auditoria.js'
import { ahora, esFecha } from '../utils/agenda.js'

const r = Router()
r.use(requireRole('superadmin'))
const leer = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v || [] } catch { return [] } }

// GET /api/auditoria?rol=admin|tecnico|superadmin&user_id=&modulo=&q=&desde=&hasta=&importante=1&ref_tipo=&ref_id=&antes_de=
r.get('/', async (req, res) => {
  const { q: c } = { q: req.query }, w = ['1 = 1'], p = []
  if (c.rol === 'tecnico') w.push(`a.rol IN ('tecnico', 'relevador')`)
  else if (['admin', 'superadmin'].includes(c.rol)) { w.push('a.rol = ?'); p.push(c.rol) }
  if (Number(c.user_id)) { w.push('a.user_id = ?'); p.push(Number(c.user_id)) }
  if (MODULOS[c.modulo]) { w.push('a.modulo = ?'); p.push(c.modulo) }
  if (c.importante === '1') w.push('a.importante = 1')
  if (esFecha(c.desde)) { w.push('a.creado >= ? + INTERVAL 3 HOUR'); p.push(c.desde) }
  if (esFecha(c.hasta)) { w.push('a.creado < ? + INTERVAL 27 HOUR'); p.push(c.hasta) }
  if (c.ref_tipo && Number(c.ref_id)) { w.push('a.ref_tipo = ? AND a.ref_id = ?'); p.push(String(c.ref_tipo), Number(c.ref_id)) }
  const busca = String(c.q || '').trim().slice(0, 60)
  if (busca) { const t = `%${busca.replace(/[\\%_]/g, '\\$&')}%`; w.push('(a.objeto LIKE ? OR a.accion LIKE ? OR a.nombre LIKE ? OR a.cambios LIKE ?)'); p.push(t, t, t, t) }
  if (Number(c.antes_de)) { w.push('a.id < ?'); p.push(Number(c.antes_de)) }
  const [l] = await pool.query(`SELECT a.id, a.user_id, a.nombre, a.rol, a.modulo, a.accion, a.objeto, a.ref_tipo, a.ref_id, a.cambios, a.importante, DATE_FORMAT(DATE_SUB(a.creado, INTERVAL 3 HOUR), '%Y-%m-%d %H:%i') AS cuando FROM auditoria a WHERE ${w.join(' AND ')} ORDER BY a.id DESC LIMIT 51`, p)
  res.json({ hoy: ahora().fecha, hay_mas: l.length > 50, cambios: l.slice(0, 50).map(x => ({ ...x, importante: !!x.importante, modulo_nombre: MODULOS[x.modulo] || x.modulo, cambios: leer(x.cambios) })) })
})
// GET /api/auditoria/filtros
r.get('/filtros', async (_req, res) => {
  const [l] = await pool.query(`SELECT a.user_id AS id, MAX(COALESCE(u.nombre, a.nombre)) AS nombre, MAX(COALESCE(u.rol, a.rol)) AS rol, COUNT(*) AS cuantos FROM auditoria a LEFT JOIN users u ON u.id = a.user_id GROUP BY a.user_id ORDER BY nombre`)
  const [[c]] = await pool.query(`SELECT valor FROM configuracion WHERE clave = 'avisar_cambios'`)
  res.json({ personas: l.map(x => ({ ...x, cuantos: Number(x.cuantos) })), modulos: Object.entries(MODULOS).map(([id, nombre]) => ({ id, nombre })), avisar: c?.valor !== '0' })
})
export default r
