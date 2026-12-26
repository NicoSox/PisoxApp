// src/controllers/turnosController.js
import pool from '../utils/db.js'
import { turnosLibres, liberar, cerrar, agendaEquipo, ahora, esFecha, anticipacionDe } from '../utils/agenda.js'
import { agendarTrabajo } from './trabajosController.js'
import { propiedadVisible, tecnicoElegido } from './visitasController.js'
import { notificar } from '../services/pushService.js'

/**
 * GET /api/turnos/disponibles?zona_id=X&desde=Y&hasta=Z&horas=H[&trabajo_id=]
 * Para que el cliente elija turno después de aprobar: días laborales con un
 * técnico libre todo lo que lleva el trabajo.
 */
export async function getTurnosDisponibles(req, res) {
  let { zona_id, propiedad_id, desde, hasta, horas = 1, tipo_trabajo_id, trabajo_id } = req.query
  if (trabajo_id) {
    const [[tc]] = await pool.query(
      `SELECT tc.horas_estimadas, tc.tipo_trabajo_id, tc.propiedad_id, p.zona_id, c.user_id FROM trabajos_cliente tc
       JOIN propiedades p ON p.id = tc.propiedad_id JOIN clientes c ON c.id = tc.cliente_id WHERE tc.id = ?`, [trabajo_id])
    if (!tc || (req.user.rol === 'user' && tc.user_id !== req.user.id)) return res.status(404).json({ error: 'Trabajo no encontrado' })
    zona_id = tc.zona_id; propiedad_id = tc.propiedad_id; horas = tc.horas_estimadas; tipo_trabajo_id = tc.tipo_trabajo_id
  }
  const soloId = tecnicoElegido(req, req.query.tecnico_id)
  if ((!zona_id && !soloId) || !esFecha(desde) || !esFecha(hasta)) return res.status(400).json({ error: 'zona_id, desde y hasta son requeridos' })
  res.json(await turnosLibres({
    soloId, zonaId: zona_id, propiedadId: await propiedadVisible(propiedad_id, req.user), desde, hasta, dur: Math.max(Math.round((parseFloat(horas) || 1) * 60), 15),
    tipoTrabajoId: tipo_trabajo_id, para: 'trabajo', esCliente: req.user.rol === 'user', antMin: await anticipacionDe(req.user.id),
  }))
}

/**
 * GET /api/turnos/agenda — agenda del técnico logueado o filtrada por tecnico_id
 */
export async function getAgenda(req, res) {
  const { tecnico_id, fecha, desde, hasta } = req.query
  const tid = req.user.rol === 'tecnico' ? req.user.id : tecnico_id

  let sql = `SELECT ta.*, tc.titulo, tc.descripcion,
             p.nombre as propiedad_nombre, p.direccion,
             cu.nombre as cliente_nombre, cu.id as cliente_user_id,
             c.telefono as cliente_telefono,
             tt.nombre as tipo_trabajo, tt.icono,
             st.nombre as subtipo_trabajo
             FROM turnos_agendados ta
             JOIN trabajos_cliente tc ON tc.id = ta.trabajo_id
             JOIN propiedades p ON p.id = tc.propiedad_id
             JOIN clientes c ON c.id = tc.cliente_id
             JOIN users cu ON cu.id = c.user_id
             LEFT JOIN tipos_trabajo tt ON tt.id = tc.tipo_trabajo_id
             LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
             WHERE 1=1`
  const params = []

  if (tid)   { sql += ' AND ta.tecnico_id = ?'; params.push(tid) }
  if (fecha) { sql += ' AND ta.fecha = ?';      params.push(fecha) }
  if (desde) { sql += ' AND ta.fecha >= ?';     params.push(desde) }
  if (hasta) { sql += ' AND ta.fecha <= ?';     params.push(hasta) }

  sql += ' ORDER BY ta.fecha ASC, ta.franja ASC'
  const [rows] = await pool.execute(sql, params)
  res.json(rows)
}

/**
 * GET /api/turnos/equipo?desde=YYYY-MM-DD&dias=7 — la agenda armada de cada
 * técnico, con horas y viajes. El técnico ve solo la suya.
 */
export async function getAgendaEquipo(req, res) {
  if (req.user.rol === 'user') return res.status(403).json({ error: 'Sin permisos' })
  const desde = esFecha(req.query.desde) ? req.query.desde : ahora().fecha
  const propia = ['tecnico', 'relevador'].includes(req.user.rol)
  res.json(await agendaEquipo({ desde, dias: Math.min(Math.max(parseInt(req.query.dias, 10) || 7, 1), 45), soloId: propia ? req.user.id : null }))
}

/**
 * POST /api/turnos { trabajo_id, fecha, franja, hora? } — igual que
 * /api/trabajos/:id/agendar (se deja por las apps viejas)
 */
export function crearTurno(req, res) {
  req.params.id = req.body.trabajo_id
  return agendarTrabajo(req, res)
}

/**
 * PATCH /api/turnos/:id/estado — técnico actualiza estado
 */
export async function updateEstadoTurno(req, res) {
  const { estado } = req.body
  const [[turno]] = await pool.execute(
    `SELECT ta.*, tc.cliente_id, c.user_id as cliente_user_id
     FROM turnos_agendados ta
     JOIN trabajos_cliente tc ON tc.id = ta.trabajo_id
     JOIN clientes c ON c.id = tc.cliente_id
     WHERE ta.id = ?`,
    [req.params.id]
  )
  if (!turno) return res.status(404).json({ error: 'No encontrado' })
  const esAdmin = ['admin', 'superadmin'].includes(req.user.rol)
  if (!esAdmin && turno.tecnico_id !== req.user.id) return res.status(403).json({ error: 'Sin permisos' })
  if (!['agendado', 'en_curso', 'completado', 'cancelado'].includes(estado)) return res.status(400).json({ error: 'Estado inválido' })

  await pool.execute(
    `UPDATE turnos_agendados SET estado = ? WHERE id = ?`,
    [estado, req.params.id]
  )

  // Sincronizar estado en trabajo_cliente
  if (estado === 'en_curso') {
    await pool.execute(
      `UPDATE trabajos_cliente SET estado = 'en_curso' WHERE id = ?`,
      [turno.trabajo_id]
    )
    await notificar(turno.cliente_user_id, 'Técnico en camino', 'El técnico comenzó el trabajo en tu propiedad.', 'trabajo', turno.trabajo_id)
  }

  if (estado === 'completado') {
    await pool.execute(
      `UPDATE trabajos_cliente SET estado = 'completado', fecha_fin = CURDATE() WHERE id = ?`,
      [turno.trabajo_id]
    )
    await cerrar('trabajo', turno.trabajo_id)
  }

  if (estado === 'cancelado') {
    await liberar('trabajo', turno.trabajo_id)
    await notificar(turno.cliente_user_id, 'Turno cancelado', 'Tu turno fue cancelado. Podés elegir otro desde la app.', 'trabajo', turno.trabajo_id)
  }

  res.json({ ok: true })
}

/**
 * GET /api/turnos/notificaciones — notificaciones del usuario logueado
 */
export async function getNotificaciones(req, res) {
  const { solo_no_leidas } = req.query
  let sql = `SELECT *, TIMESTAMPDIFF(MINUTE, created_at, NOW()) AS hace_min FROM notificaciones WHERE user_id = ?`
  const params = [req.user.id]
  if (solo_no_leidas === '1') { sql += ' AND leida = 0' }
  sql += ' ORDER BY created_at DESC LIMIT 50'
  const [rows] = await pool.execute(sql, params)
  res.json(rows)
}

export async function marcarLeida(req, res) {
  await pool.execute(
    `UPDATE notificaciones SET leida = 1 WHERE id = ? AND user_id = ?`,
    [req.params.id, req.user.id]
  )
  res.json({ ok: true })
}

export async function marcarTodasLeidas(req, res) {
  await pool.execute(
    `UPDATE notificaciones SET leida = 1 WHERE user_id = ?`,
    [req.user.id]
  )
  res.json({ ok: true })
}

// POST /api/turnos/notificaciones/probar — se manda un aviso a uno mismo
export async function probarAviso(req, res) {
  await notificar(req.user.id, `Prueba para ${req.user.nombre}`, `Es de tu cuenta de ${{ superadmin: 'admin general', admin: 'administración', tecnico: 'técnico', relevador: 'relevador', user: 'cliente' }[req.user.rol] || req.user.rol}. Si escuchaste el sonido, está todo listo.`, 'general', null)
  const [[u]] = await pool.execute(`SELECT expo_push_token IS NOT NULL AS registrado FROM users WHERE id = ?`, [req.user.id])
  res.json({ ok: true, registrado: !!u?.registrado })
}
