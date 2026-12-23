// src/controllers/solicitudesBajaController.js
// ─────────────────────────────────────────────────────────────────────────────
// "No puedo ir" (dic 2026). El técnico avisa por qué no puede hacer algo que le
// asignaron. Si avisa con tiempo (aviso_baja_horas, 24 por defecto) se resuelve
// solo: va otro o el cliente elige otro día. Si avisa sobre la hora queda
// marcado y lo decide administración; si nadie contesta en una hora, se resuelve
// igual para no dejar al cliente esperando.
// ─────────────────────────────────────────────────────────────────────────────
import pool from '../utils/db.js'
import { notificar, notificarAdmins } from '../services/pushService.js'
import { buscarAsignacion, horasPara, numeroConfig, reasignar } from '../utils/reasignar.js'

const ES_ADMIN = (u) => ['admin', 'superadmin'].includes(u?.rol)
const falta = (h) => (h == null ? '' : h <= 0 ? 'el turno ya empezó' : h < 1 ? `faltan ${Math.round(h * 60)} min` : `faltan ${String(Math.round(h)).replace('.', ',')} h`)

// POST /api/solicitudes-baja  { tipo: 'visita'|'trabajo', ref_id, motivo }
export async function crearSolicitud(req, res) {
  if (!['tecnico', 'relevador'].includes(req.user.rol)) return res.status(403).json({ error: 'Solo el técnico asignado puede pedirlo' })
  const tipo = req.body.tipo === 'visita' ? 'visita' : req.body.tipo === 'trabajo' ? 'trabajo' : null
  const refId = Number(req.body.ref_id) || 0
  const motivo = String(req.body.motivo || '').trim().slice(0, 255)
  if (!tipo || !refId) return res.status(400).json({ error: 'Datos incompletos' })
  if (motivo.length < 3) return res.status(400).json({ error: 'Contá brevemente el motivo' })

  const a = await buscarAsignacion(tipo, refId)
  if (!a || a.tecnico_id !== req.user.id) return res.status(404).json({ error: 'No tenés asignado ese trabajo' })
  if (!a.activa) return res.status(400).json({ error: 'Ese trabajo ya no está pendiente' })
  if (a.estado === 'en_curso') return res.status(400).json({ error: 'Ya lo empezaste. Si no se puede terminar, usá Reprogramar.' })
  const [[ya]] = await pool.execute(`SELECT id FROM solicitudes_baja WHERE tipo = ? AND ref_id = ? AND tecnico_id = ? AND estado = 'pendiente'`, [tipo, refId, req.user.id])
  if (ya) return res.status(409).json({ error: 'Ya avisaste, esperá la respuesta' })

  const horas = await horasPara(a), minimo = await numeroConfig('aviso_baja_horas', 24)
  const aTiempo = horas == null || horas >= minimo
  const solo = aTiempo && !!(await numeroConfig('reasignar_solo', 1))
  const [r] = await pool.query(
    `INSERT INTO solicitudes_baja (tipo, ref_id, tecnico_id, motivo, horas_antes, a_tiempo, estado, respondido_at) VALUES (?, ?, ?, ?, ?, ?, ?, ${solo ? 'UTC_TIMESTAMP()' : 'NULL'})`,
    [tipo, refId, req.user.id, motivo, horas == null ? null : Math.max(Math.min(horas, 9999), -9999), aTiempo ? 1 : 0, solo ? 'aceptada' : 'pendiente'])

  if (solo) {
    const { nuevo } = await reasignar(a, { excluirId: req.user.id, quien: `${req.user.nombre} (${motivo})` })
    return res.status(201).json({ id: r.insertId, estado: 'aceptada', a_tiempo: true, reasignado: !!nuevo })
  }
  await notificarAdmins(aTiempo ? 'Un técnico no puede ir' : 'URGENTE: un técnico no puede ir',
    `${req.user.nombre || 'Un técnico'} no puede hacer "${a.titulo}" (${a.lugar})${aTiempo ? '' : `, ${falta(horas)}`}. Motivo: ${motivo}`, tipo, refId)
  res.status(201).json({ id: r.insertId, estado: 'pendiente', a_tiempo: aTiempo, minimo })
}

// GET /api/solicitudes-baja/mias — los pedidos del técnico (para mostrar el estado)
export async function misSolicitudes(req, res) {
  const [rows] = await pool.execute(
    `SELECT id, tipo, ref_id, motivo, estado, respuesta, a_tiempo, created_at, respondido_at FROM solicitudes_baja WHERE tecnico_id = ? ORDER BY created_at DESC LIMIT 200`, [req.user.id])
  res.json(rows)
}

// GET /api/solicitudes-baja/regla — con cuánto tiempo hay que avisar
export async function regla(_req, res) {
  res.json({ horas: await numeroConfig('aviso_baja_horas', 24), solo: !!(await numeroConfig('reasignar_solo', 1)) })
}

// GET /api/solicitudes-baja?estado=pendiente — admin
export async function listarSolicitudes(req, res) {
  if (!ES_ADMIN(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  const estado = ['pendiente', 'aceptada', 'rechazada'].includes(req.query.estado) ? req.query.estado : 'pendiente'
  const [rows] = await pool.execute(
    `SELECT sb.*, u.nombre AS tecnico_nombre, CASE WHEN sb.tipo = 'visita' THEN COALESCE(tt.nombre, 'Visita técnica') ELSE tc.titulo END AS titulo,
            COALESCE(pv.nombre, pt.nombre) AS lugar, CASE WHEN sb.tipo = 'visita' THEN COALESCE(v.fecha_confirmada, v.fecha_solicitada) ELSE tc.fecha_inicio END AS fecha
     FROM solicitudes_baja sb JOIN users u ON u.id = sb.tecnico_id
     LEFT JOIN visitas_tecnicas v ON sb.tipo = 'visita' AND v.id = sb.ref_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id LEFT JOIN propiedades pv ON pv.id = v.propiedad_id
     LEFT JOIN trabajos_cliente tc ON sb.tipo = 'trabajo' AND tc.id = sb.ref_id LEFT JOIN propiedades pt ON pt.id = tc.propiedad_id
     WHERE sb.estado = ? ORDER BY sb.created_at ${estado === 'pendiente' ? 'ASC' : 'DESC'} LIMIT 200`, [estado])
  res.json(rows)
}

// PATCH /api/solicitudes-baja/:id  { aceptar: bool, respuesta? } — admin
export async function responderSolicitud(req, res) {
  if (!ES_ADMIN(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  const [[sb]] = await pool.execute(`SELECT * FROM solicitudes_baja WHERE id = ?`, [req.params.id])
  if (!sb) return res.status(404).json({ error: 'Pedido no encontrado' })
  const aceptar = !!req.body.aceptar, respuesta = String(req.body.respuesta || '').trim().slice(0, 255) || null
  const [m] = await pool.query(`UPDATE solicitudes_baja SET estado = ?, respuesta = ?, respondido_por = ?, respondido_at = UTC_TIMESTAMP() WHERE id = ? AND estado = 'pendiente'`, [aceptar ? 'aceptada' : 'rechazada', respuesta, req.user.id, sb.id])
  if (!m.affectedRows) return res.status(400).json({ error: 'Ese pedido ya fue respondido' })

  const a = await buscarAsignacion(sb.tipo, sb.ref_id)
  let r = {}
  if (aceptar && a?.activa && a.tecnico_id === sb.tecnico_id) {
    const [[u]] = await pool.query(`SELECT nombre FROM users WHERE id = ?`, [sb.tecnico_id])
    r = await reasignar(a, { excluirId: sb.tecnico_id, quien: u?.nombre })
  }
  const titulo = a?.titulo || (sb.tipo === 'visita' ? 'la visita' : 'el trabajo')
  await notificar(sb.tecnico_id, aceptar ? 'Ya no lo tenés asignado' : 'Tenés que ir igual',
    aceptar ? `Se resolvió "${titulo}".${respuesta ? ` ${respuesta}` : ''}` : `Seguís a cargo de "${titulo}".${respuesta ? ` Motivo: ${respuesta}` : ''}`, sb.tipo, sb.ref_id)
  res.json({ ok: true, estado: aceptar ? 'aceptada' : 'rechazada', reasignado_a: r.nuevo?.nombre || null, elige_cliente: aceptar && !r.nuevo })
}
