// src/controllers/sueldosController.js — cómo cobra cada uno (solo superadmin)
import pool from '../utils/db.js'
import { ahora, esFecha, sumarDias } from '../utils/agenda.js'
import { pesos } from '../utils/cobros.js'
import { reglas } from '../utils/equipo.js'
import { CADA, formasDe, formaEl, sueldos } from '../utils/sueldos.js'
import { notificar } from '../services/pushService.js'

const STAFF = ['tecnico', 'relevador', 'admin', 'superadmin']
const mal = (t, status = 400) => Object.assign(new Error(t), { status })
const plata = (v) => { const m = Math.round(Number(v) * 100) / 100; return m >= 0 && m < 1e10 ? m : null }
const persona = async (id) => { const [[u]] = await pool.query(`SELECT id, nombre, activo FROM users WHERE id = ? AND rol IN (?)`, [Number(id) || 0, STAFF]); if (!u) throw mal('Esa persona no existe', 404); return u }
const fechaTxt = (f) => f.split('-').reverse().join('/')

// GET /api/equipo/sueldos
export async function listar(_req, res) {
  const hoy = ahora().fecha
  const [us] = await pool.query(`SELECT id, nombre, rol FROM users WHERE activo = 1 AND rol IN (?) ORDER BY rol IN ('admin', 'superadmin'), nombre`, [STAFF])
  const f = await formasDe(us.map(u => u.id)), s = await sueldos()
  res.json({ hoy, reglas: await reglas(), personas: us.map(u => { const l = f.get(u.id) || []; return { ...u, ahora: formaEl(l, hoy), cambios: [...l].reverse(), periodos: s.filter(x => x.user_id === u.id).reverse().slice(0, 12) } }) })
}

// POST /api/equipo/sueldos/:id { forma: 'reparto' | 'sueldo', monto?, cada?, con_parte?, desde?, nota? }
export async function cambiar(req, res) {
  const u = await persona(req.params.id), hoy = ahora().fecha, { forma } = req.body, desde = req.body.desde || hoy
  if (!['reparto', 'sueldo'].includes(forma)) throw mal('Elegí cómo cobra')
  if (!u.activo) throw mal('Esa cuenta está desactivada')
  if (!esFecha(desde) || desde < sumarDias(hoy, -366) || desde > sumarDias(hoy, 366)) throw mal('La fecha tiene que estar dentro del último año o del próximo')
  const s = forma === 'sueldo', monto = s ? plata(req.body.monto) : null
  if (s && !monto) throw mal('Escribí cuánto cobra')
  if (s && !CADA.includes(req.body.cada)) throw mal('Elegí cada cuánto cobra')
  await pool.query(
    `INSERT INTO formas_cobro (user_id, desde, forma, monto, cada, con_parte, nota, creado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE forma = VALUES(forma), monto = VALUES(monto), cada = VALUES(cada), con_parte = VALUES(con_parte), nota = VALUES(nota), creado_por = VALUES(creado_por)`,
    [u.id, desde, forma, monto, s ? req.body.cada : null, s && req.body.con_parte ? 1 : 0, String(req.body.nota || '').trim().slice(0, 200) || null, req.user.id])
  if (u.id !== req.user.id) await notificar(u.id, 'Cambió cómo cobrás', `Desde el ${fechaTxt(desde)}: ${s ? `${pesos(monto)} por ${req.body.cada}${req.body.con_parte ? ', más tu parte de los trabajos' : ''}` : 'tu parte de cada trabajo'}.`, 'registro', null).catch(() => {})
  res.status(201).json({ ok: true })
}

// DELETE /api/equipo/sueldos/cambios/:id — se cargó mal: sigue valiendo lo de antes
export async function borrarCambio(req, res) {
  const [r] = await pool.query(`DELETE FROM formas_cobro WHERE id = ?`, [Number(req.params.id) || 0])
  if (!r.affectedRows) throw mal('Ese cambio ya no está', 404)
  res.json({ ok: true })
}

// PUT /api/equipo/sueldos/:id/periodo { periodo, monto: número | null, nota? }
// Descuento, premio o aguinaldo en un período puntual. null = lo calculado
export async function ajustar(req, res) {
  const u = await persona(req.params.id), p = (await sueldos(u.id)).find(x => x.periodo === req.body.periodo)
  if (!p) throw mal('Ese período no existe', 404)
  if (req.body.monto === null) { await pool.query(`DELETE FROM sueldos_ajustes WHERE user_id = ? AND periodo = ?`, [u.id, p.periodo]); return res.json({ ok: true }) }
  const monto = plata(req.body.monto)
  if (monto == null) throw mal('El monto no es válido')
  if (monto < p.pagado) throw mal(`Ya se le pagaron ${pesos(p.pagado)} de ese sueldo. Anulá ese pago primero.`)
  await pool.query(`INSERT INTO sueldos_ajustes (user_id, periodo, monto, nota, creado_por) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE monto = VALUES(monto), nota = VALUES(nota), creado_por = VALUES(creado_por)`, [u.id, p.periodo, monto, String(req.body.nota || '').trim().slice(0, 200) || null, req.user.id])
  res.json({ ok: true })
}
