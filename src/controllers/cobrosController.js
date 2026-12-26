// src/controllers/cobrosController.js — seña, saldo y quién debe
import pool from '../utils/db.js'
import { ahora, esFecha } from '../utils/agenda.js'
import { cuentaDe, pagosDe, resumenCobros, MEDIOS, pesos } from '../utils/cobros.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

const esAdmin = (u) => ['admin', 'superadmin'].includes(u.rol)
// "Que el técnico pueda anotar lo que cobra" se prende en Configuración
async function tecnicoCobra() {
  const [[c]] = await pool.query(`SELECT valor FROM configuracion WHERE clave = 'tecnico_cobra'`)
  return c?.valor === '1'
}
async function ver(req) {
  const t = await cuentaDe(req.params.id)
  if (!t) return { status: 404, error: 'Trabajo no encontrado' }
  if (esAdmin(req.user)) return { t }
  if (req.user.rol === 'user' && t.user_id === req.user.id && t.cobrable) return { t }
  if (req.user.rol === 'tecnico' && t.tecnico_id === req.user.id && await tecnicoCobra()) return { t }
  return { status: req.user.rol === 'user' ? 404 : 403, error: 'Sin permisos' }
}

// GET /api/cobros — administración
export async function listar(_req, res) { res.json(await resumenCobros()) }

// GET /api/cobros/trabajo/:id
export async function cuenta(req, res) {
  const { t, status, error } = await ver(req)
  if (error) return res.status(status).json({ error })
  const pagos = await pagosDe(t.id, esAdmin(req.user))
  if (req.user.rol === 'user') {
    // El cliente ve sus números y sus pagos, no las notas internas
    if (t.cobro_cerrado || t.total == null) return res.json({ oculto: true, pagos: [] })
    return res.json({ total: t.total, pagado: t.pagado, saldo: t.saldo, sena: t.sena, falta_sena: t.falta_sena, pagos: pagos.map(({ id, monto, tipo, medio, fecha }) => ({ id, monto, tipo, medio, fecha })) })
  }
  res.json({ ...t, pagos, medios: MEDIOS })
}

// POST /api/cobros/trabajo/:id { monto, medio, tipo?, fecha?, nota?, aunque_sobre? }
export async function registrar(req, res) {
  const { t, status, error } = await ver(req)
  if (error || req.user.rol === 'user') return res.status(status || 403).json({ error: error || 'Sin permisos' })
  const monto = Math.round(Number(req.body.monto) * 100) / 100, medio = MEDIOS.includes(req.body.medio) ? req.body.medio : null
  const hoy = ahora().fecha, fecha = req.body.fecha || hoy
  if (!(monto > 0) || monto > 1e10) return res.status(400).json({ error: 'Escribí cuánto se cobró' })
  if (!medio) return res.status(400).json({ error: 'Elegí cómo pagó' })
  if (!esFecha(fecha) || fecha > hoy) return res.status(400).json({ error: 'La fecha del pago no puede ser futura' })
  if (!t.cobrable) return res.status(400).json({ error: 'El cliente todavía no aprobó este trabajo' })
  if (t.cobro_cerrado) return res.status(400).json({ error: 'Esta cuenta está cerrada. Reabrila para cargar un pago.' })
  if (t.total != null && monto > t.saldo + 0.009 && !req.body.aunque_sobre) return res.status(409).json({ error: `El saldo es ${pesos(t.saldo)} y estás cargando ${pesos(monto)}.`, sobra: true })
  const tipo = req.body.tipo === 'sena' ? 'sena' : 'pago'
  const [r] = await pool.query(`INSERT INTO pagos (trabajo_id, monto, tipo, medio, nota, fecha, registrado_por) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [t.id, monto, tipo, medio, String(req.body.nota || '').trim().slice(0, 300) || null, fecha, req.user.id])
  const c = await cuentaDe(t.id)
  await notificar(t.user_id, 'Recibimos tu pago', `${pesos(monto)} por "${t.titulo}". ${c.total == null ? '' : c.saldo > 0 ? `Te queda un saldo de ${pesos(c.saldo)}.` : 'Está todo pago. ¡Gracias!'}`.trim(), 'trabajo', t.id).catch(() => {})
  if (!esAdmin(req.user)) await notificarAdmins('Cobro cargado por un técnico', `${req.user.nombre} anotó ${pesos(monto)} (${medio}) de "${t.titulo}", ${t.para}.`, 'trabajo', t.id).catch(() => {})
  res.status(201).json({ id: r.insertId, ok: true, saldo: c.saldo })
}

// DELETE /api/cobros/:id { motivo } — no se borra: queda anulado y con el motivo
export async function anular(req, res) {
  const motivo = String(req.body?.motivo || '').trim().slice(0, 200)
  if (!motivo) return res.status(400).json({ error: 'Poné por qué lo anulás' })
  const [r] = await pool.query(`UPDATE pagos SET anulado_el = UTC_TIMESTAMP(), anulado_por = ?, anulado_motivo = ? WHERE id = ? AND anulado_el IS NULL`, [req.user.id, motivo, Number(req.params.id) || 0])
  if (!r.affectedRows) return res.status(404).json({ error: 'Ese pago no existe o ya estaba anulado' })
  res.json({ ok: true })
}

// PUT /api/cobros/trabajo/:id { precio?: número|null, cerrado?: bool }
// precio null = vuelve a valer el total del presupuesto
export async function ajustar(req, res) {
  const t = await cuentaDe(req.params.id)
  if (!t) return res.status(404).json({ error: 'Trabajo no encontrado' })
  if (req.body.precio !== undefined) {
    const p = req.body.precio === null ? null : Math.round(Number(req.body.precio) * 100) / 100
    if (p !== null && !(p > 0 && p < 1e10)) return res.status(400).json({ error: 'El precio no es válido' })
    await pool.query(`UPDATE trabajos_cliente SET precio = ? WHERE id = ?`, [p, t.id])
  }
  if (req.body.cerrado !== undefined) await pool.query(`UPDATE trabajos_cliente SET cobro_cerrado = ? WHERE id = ?`, [req.body.cerrado ? 1 : 0, t.id])
  res.json(await cuentaDe(t.id))
}
