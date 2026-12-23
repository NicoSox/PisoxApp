// src/controllers/ausenciasController.js
import pool from '../utils/db.js'
import { notificar, notificarAdmins } from '../services/pushService.js'
import { ahora, choquesConMeli, esFecha, sumarDias } from '../utils/agenda.js'

// GET — el técnico/relevador ve las suyas, admin/superadmin ve todas
export async function listAusencias(req, res) {
  const esStaff = ['admin', 'superadmin'].includes(req.user.rol)
  let sql = `SELECT sa.*, u.nombre as solicitante, u.rol as solicitante_rol,
             a.nombre as respondido_por_nombre
             FROM solicitudes_ausencia sa
             JOIN users u ON u.id = sa.user_id
             LEFT JOIN users a ON a.id = sa.respondido_por
             WHERE 1=1`
  const params = []

  if (!esStaff) {
    sql += ' AND sa.user_id = ?'
    params.push(req.user.id)
  }

  const { estado, user_id, desde, hasta } = req.query
  if (estado)  { sql += ' AND sa.estado = ?';      params.push(estado) }
  if (user_id && esStaff) { sql += ' AND sa.user_id = ?'; params.push(user_id) }
  if (desde)   { sql += ' AND sa.fecha_desde >= ?'; params.push(desde) }
  if (hasta)   { sql += ' AND sa.fecha_hasta <= ?'; params.push(hasta) }

  sql += ' ORDER BY sa.created_at DESC'
  const [rows] = await pool.execute(sql, params)
  // Lo que ya tiene dado esos días, para decidir antes de aprobar
  if (esStaff) for (const r of rows.filter(x => x.estado === 'pendiente')) r.choques = await choquesConMeli(r.user_id, f => f >= String(r.fecha_desde).slice(0, 10) && f <= String(r.fecha_hasta).slice(0, 10))
  res.json(rows)
}

const NOMBRE = { vacaciones: 'vacaciones', dia_libre: 'día libre', enfermedad: 'licencia por enfermedad' }
const dm = (f) => String(f).slice(0, 10).split('-').reverse().slice(0, 2).join('/')
const rango = (d, h) => (String(d).slice(0, 10) === String(h).slice(0, 10) ? `el ${dm(d)}` : `del ${dm(d)} al ${dm(h)}`)
const dias = (d, h) => { const l = []; for (let f = String(d).slice(0, 10); f <= String(h).slice(0, 10) && l.length < 400; f = sumarDias(f, 1)) l.push(f); return l }

// Mientras dura, no se le da nada. Al anularla, vuelve a quedar disponible.
async function bloquear(userId, desde, hasta) {
  const filas = dias(desde, hasta).flatMap(f => ['mañana', 'tarde'].map(fr => [userId, f, fr, 0, 0]))
  if (filas.length) await pool.query(`INSERT INTO disponibilidad_tecnicos (tecnico_id, fecha, franja, horas_disponibles, bloqueado_ml) VALUES ? ON DUPLICATE KEY UPDATE horas_disponibles = 0`, [filas])
}
async function liberarDias(aus) {
  await pool.query(`DELETE FROM disponibilidad_tecnicos WHERE tecnico_id = ? AND fecha BETWEEN ? AND ? AND horas_disponibles <= 0 AND bloqueado_ml = 0`, [aus.user_id, aus.fecha_desde, aus.fecha_hasta])
  // Si otra licencia aprobada pisa esos días, sigue bloqueando
  const [otras] = await pool.query(`SELECT fecha_desde, fecha_hasta FROM solicitudes_ausencia WHERE user_id = ? AND id <> ? AND estado = 'aprobada' AND fecha_desde <= ? AND fecha_hasta >= ?`, [aus.user_id, aus.id, aus.fecha_hasta, aus.fecha_desde])
  for (const o of otras) await bloquear(aus.user_id, o.fecha_desde, o.fecha_hasta)
}

// POST { tipo, fecha_desde, fecha_hasta, motivo } — el pedido propio.
// Administración puede cargarla por otro (user_id): queda aprobada en el acto.
export async function createAusencia(req, res) {
  if (req.user.rol === 'user') return res.status(403).json({ error: 'Sin permisos' })
  const { tipo, fecha_desde: d, fecha_hasta: h, motivo } = req.body
  const admin = ['admin', 'superadmin'].includes(req.user.rol), para = admin && Number(req.body.user_id) ? Number(req.body.user_id) : req.user.id
  if (!NOMBRE[tipo]) return res.status(400).json({ error: 'Elegí el tipo de ausencia' })
  if (!esFecha(d) || !esFecha(h)) return res.status(400).json({ error: 'Elegí las fechas' })
  if (h < d) return res.status(400).json({ error: 'La fecha de vuelta es anterior a la de salida' })
  if (dias(d, h).length > 90) return res.status(400).json({ error: 'Son más de 90 días: cargala en partes' })
  const hoy = ahora().fecha
  if (!admin) {
    // Enfermarse no se avisa con anticipación
    const [[cfg]] = await pool.execute(`SELECT valor FROM configuracion WHERE clave = 'anticipacion_ausencia_dias'`)
    const n = parseInt(cfg?.valor, 10), min = tipo === 'enfermedad' ? 0 : Number.isFinite(n) ? n : 3
    if (d < sumarDias(hoy, min)) return res.status(400).json({ error: min ? `Hay que pedirla con al menos ${min} días de anticipación` : 'Esa fecha ya pasó' })
  }
  const [[pisa]] = await pool.query(`SELECT fecha_desde, fecha_hasta FROM solicitudes_ausencia WHERE user_id = ? AND estado <> 'rechazada' AND fecha_desde <= ? AND fecha_hasta >= ? LIMIT 1`, [para, h, d])
  if (pisa) return res.status(409).json({ error: `Ya hay una ausencia ${rango(pisa.fecha_desde, pisa.fecha_hasta)}` })
  const [[quien]] = await pool.query(`SELECT nombre FROM users WHERE id = ? AND rol <> 'user'`, [para])
  if (!quien) return res.status(404).json({ error: 'Persona no encontrada' })

  const directa = admin && para !== req.user.id
  const [r] = await pool.query(
    `INSERT INTO solicitudes_ausencia (user_id, tipo, fecha_desde, fecha_hasta, motivo, estado, respondido_por, respondido_at) VALUES (?, ?, ?, ?, ?, ?, ?, ${directa ? 'NOW()' : 'NULL'})`,
    [para, tipo, d, h, String(motivo || '').trim().slice(0, 500) || null, directa ? 'aprobada' : 'pendiente', directa ? req.user.id : null])
  if (directa) {
    await bloquear(para, d, h)
    await notificar(para, 'Te cargaron una ausencia', `${NOMBRE[tipo].charAt(0).toUpperCase() + NOMBRE[tipo].slice(1)} ${rango(d, h)}.`, 'general', r.insertId)
  } else await notificarAdmins('Solicitud de ausencia', `${req.user.nombre} pidió ${NOMBRE[tipo]} ${rango(d, h)}.`, 'general', r.insertId)
  res.status(201).json({ id: r.insertId, ok: true, estado: directa ? 'aprobada' : 'pendiente', choques: directa ? await choquesConMeli(para, f => f >= d && f <= h) : [] })
}

export async function responderAusencia(req, res) {
  const { estado, respuesta_admin } = req.body
  if (!['aprobada', 'rechazada'].includes(estado)) {
    return res.status(400).json({ error: 'estado debe ser aprobada o rechazada' })
  }

  const [[aus] ]= await pool.execute(
    `SELECT * FROM solicitudes_ausencia WHERE id = ?`, [req.params.id]
  )
  if (!aus) return res.status(404).json({ error: 'No encontrada' })

  if (aus.estado !== 'pendiente') return res.status(400).json({ error: `Esa solicitud ya está ${aus.estado}` })

  await pool.execute(
    `UPDATE solicitudes_ausencia
     SET estado=?, respuesta_admin=?, respondido_por=?, respondido_at=NOW()
     WHERE id=?`,
    [estado, String(respuesta_admin || '').trim().slice(0, 500) || null, req.user.id, req.params.id]
  )
  if (estado === 'aprobada') await bloquear(aus.user_id, aus.fecha_desde, aus.fecha_hasta)

  const que = `${NOMBRE[aus.tipo] || 'ausencia'} ${rango(aus.fecha_desde, aus.fecha_hasta)}`
  await notificar(aus.user_id, estado === 'aprobada' ? 'Ausencia aprobada' : 'Ausencia rechazada',
    `Tu pedido de ${que} fue ${estado === 'aprobada' ? 'aprobado' : 'rechazado'}.${respuesta_admin ? ` ${String(respuesta_admin).trim().slice(0, 200)}` : ''}`, 'general', aus.id)

  res.json({ ok: true, choques: estado === 'aprobada' ? await choquesConMeli(aus.user_id, f => f >= String(aus.fecha_desde).slice(0, 10) && f <= String(aus.fecha_hasta).slice(0, 10)) : [] })
}

export async function deleteAusencia(req, res) {
  const [[aus]] = await pool.execute(
    `SELECT * FROM solicitudes_ausencia WHERE id = ?`, [req.params.id]
  )
  if (!aus) return res.status(404).json({ error: 'No encontrada' })
  const admin = ['admin','superadmin'].includes(req.user.rol)
  if (aus.user_id !== req.user.id && !admin) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  // Administración puede anular una aprobada (volvió antes): libera esos días
  if (aus.estado !== 'pendiente' && !(admin && aus.estado === 'aprobada')) {
    return res.status(400).json({ error: 'Ya fue respondida: pedile a administración que la anule' })
  }
  if (aus.estado === 'aprobada') {
    await liberarDias(aus)
    await notificar(aus.user_id, 'Ausencia anulada', `Administración anuló tu ${NOMBRE[aus.tipo] || 'ausencia'} ${rango(aus.fecha_desde, aus.fecha_hasta)}.`, 'general', aus.id)
  }
  await pool.execute(`DELETE FROM solicitudes_ausencia WHERE id = ?`, [req.params.id])
  res.json({ ok: true })
}
