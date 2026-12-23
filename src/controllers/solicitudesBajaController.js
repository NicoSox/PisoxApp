// src/controllers/solicitudesBajaController.js
// ─────────────────────────────────────────────────────────────────────────────
// Pedidos de baja (dic 2026): el técnico no elige qué hace, pero puede pedir
// que no lo tengan en cuenta para una visita o un trabajo que le asignaron.
// Administración acepta (queda sin técnico para reasignar) o rechaza.
// ─────────────────────────────────────────────────────────────────────────────
import pool from '../utils/db.js'
import { notificar, notificarAdmins } from '../services/pushService.js'
import { reservar, liberar } from '../utils/agenda.js'

const ES_ADMIN = (u) => ['admin', 'superadmin'].includes(u?.rol)
const VISITA_ACTIVA  = ['pendiente', 'confirmada']
const TRABAJO_ACTIVO = ['aprobado', 'agendado', 'en_curso']

// Las fechas se piden ya como 'YYYY-MM-DD' (DATE_FORMAT) para no depender
// de la zona horaria de la conexión (el pool usa UTC)
const fechaStr = (v) => (v ? String(v).slice(0, 10) : null)

async function buscarAsignacion(tipo, refId) {
  if (tipo === 'visita') {
    const [[v]] = await pool.execute(
      `SELECT v.id, v.estado, v.tecnico_asignado_id AS tecnico_id,
              DATE_FORMAT(COALESCE(v.fecha_confirmada, v.fecha_solicitada), '%Y-%m-%d') AS fecha,
              COALESCE(v.franja_confirmada, v.franja) AS franja, v.hora, v.duracion_min AS dur, v.zona_id, v.propiedad_id, v.tipo_trabajo_id,
              COALESCE(tt.nombre, 'Visita técnica') AS titulo, p.nombre AS lugar
       FROM visitas_tecnicas v
       JOIN propiedades p ON p.id = v.propiedad_id
       LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
       WHERE v.id = ?`, [refId])
    return v ? { ...v, activa: VISITA_ACTIVA.includes(v.estado) } : null
  }
  const [[t]] = await pool.execute(
    `SELECT tc.id, tc.estado, tc.tecnico_id, DATE_FORMAT(tc.fecha_inicio, '%Y-%m-%d') AS fecha, tc.titulo, p.nombre AS lugar,
            p.zona_id, tc.propiedad_id, tc.tipo_trabajo_id,
            (SELECT ta.franja FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.tecnico_id = tc.tecnico_id
              ORDER BY ta.id DESC LIMIT 1) AS franja,
            (SELECT ta.hora FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.tecnico_id = tc.tecnico_id
              ORDER BY ta.id DESC LIMIT 1) AS hora,
            ROUND(tc.horas_estimadas * 60) AS dur
     FROM trabajos_cliente tc JOIN propiedades p ON p.id = tc.propiedad_id
     WHERE tc.id = ?`, [refId])
  return t ? { ...t, activa: TRABAJO_ACTIVO.includes(t.estado) } : null
}

// POST /api/solicitudes-baja  { tipo: 'visita'|'trabajo', ref_id, motivo }
export async function crearSolicitud(req, res) {
  if (!['tecnico', 'relevador'].includes(req.user.rol)) {
    return res.status(403).json({ error: 'Solo el técnico asignado puede pedirlo' })
  }
  const tipo = req.body.tipo === 'visita' ? 'visita' : req.body.tipo === 'trabajo' ? 'trabajo' : null
  const refId = Number(req.body.ref_id) || 0
  const motivo = String(req.body.motivo || '').trim().slice(0, 255)
  if (!tipo || !refId) return res.status(400).json({ error: 'Datos incompletos' })
  if (motivo.length < 3) return res.status(400).json({ error: 'Contá brevemente el motivo' })

  const a = await buscarAsignacion(tipo, refId)
  if (!a || a.tecnico_id !== req.user.id) return res.status(404).json({ error: 'No tenés asignado ese trabajo' })
  if (!a.activa) return res.status(400).json({ error: 'Ese trabajo ya no está pendiente' })

  const [[ya]] = await pool.execute(
    `SELECT id FROM solicitudes_baja WHERE tipo = ? AND ref_id = ? AND tecnico_id = ? AND estado = 'pendiente'`,
    [tipo, refId, req.user.id])
  if (ya) return res.status(409).json({ error: 'Ya pediste la baja de este trabajo, esperá la respuesta' })

  const [r] = await pool.execute(
    `INSERT INTO solicitudes_baja (tipo, ref_id, tecnico_id, motivo) VALUES (?, ?, ?, ?)`,
    [tipo, refId, req.user.id, motivo])

  await notificarAdmins(
    'Pedido de baja de un técnico',
    `${req.user.nombre || 'Un técnico'} pide no hacer "${a.titulo}" (${a.lugar}). Motivo: ${motivo}`,
    tipo, refId)

  res.status(201).json({ id: r.insertId, estado: 'pendiente' })
}

// GET /api/solicitudes-baja/mias — los pedidos del técnico (para mostrar el estado)
export async function misSolicitudes(req, res) {
  const [rows] = await pool.execute(
    `SELECT id, tipo, ref_id, motivo, estado, respuesta, created_at, respondido_at
     FROM solicitudes_baja WHERE tecnico_id = ? ORDER BY created_at DESC LIMIT 200`,
    [req.user.id])
  res.json(rows)
}

// GET /api/solicitudes-baja?estado=pendiente — admin
export async function listarSolicitudes(req, res) {
  if (!ES_ADMIN(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  const estado = ['pendiente', 'aceptada', 'rechazada'].includes(req.query.estado) ? req.query.estado : 'pendiente'
  const [rows] = await pool.execute(
    `SELECT sb.*, u.nombre AS tecnico_nombre,
            CASE WHEN sb.tipo = 'visita' THEN COALESCE(tt.nombre, 'Visita técnica') ELSE tc.titulo END AS titulo,
            COALESCE(pv.nombre, pt.nombre) AS lugar,
            CASE WHEN sb.tipo = 'visita' THEN COALESCE(v.fecha_confirmada, v.fecha_solicitada) ELSE tc.fecha_inicio END AS fecha
     FROM solicitudes_baja sb
     JOIN users u ON u.id = sb.tecnico_id
     LEFT JOIN visitas_tecnicas v ON sb.tipo = 'visita' AND v.id = sb.ref_id
     LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
     LEFT JOIN propiedades pv ON pv.id = v.propiedad_id
     LEFT JOIN trabajos_cliente tc ON sb.tipo = 'trabajo' AND tc.id = sb.ref_id
     LEFT JOIN propiedades pt ON pt.id = tc.propiedad_id
     WHERE sb.estado = ?
     ORDER BY sb.created_at ${estado === 'pendiente' ? 'ASC' : 'DESC'}
     LIMIT 200`, [estado])
  res.json(rows)
}

// PATCH /api/solicitudes-baja/:id  { aceptar: bool, respuesta? } — admin
// Aceptar deja la visita/trabajo sin técnico para que administración lo
// reasigne (los turnos de ese técnico se cancelan). Rechazar lo deja igual.
export async function responderSolicitud(req, res) {
  if (!ES_ADMIN(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  const [[sb]] = await pool.execute(`SELECT * FROM solicitudes_baja WHERE id = ?`, [req.params.id])
  if (!sb) return res.status(404).json({ error: 'Pedido no encontrado' })
  if (sb.estado !== 'pendiente') return res.status(400).json({ error: 'Ese pedido ya fue respondido' })

  const aceptar = !!req.body.aceptar
  const respuesta = String(req.body.respuesta || '').trim().slice(0, 255) || null
  const a = await buscarAsignacion(sb.tipo, sb.ref_id)

  // Al aceptar se busca otro técnico para el mismo día y franja (de la zona,
  // que reciba clientes y sepa del rubro). Si no hay, queda sin técnico y se
  // avisa a administración para que lo resuelva.
  let reemplazo = null
  if (aceptar && a && a.tecnico_id === sb.tecnico_id) {
    const fecha = fechaStr(a.fecha)
    const dur = Number(a.dur) || 60
    await liberar(sb.tipo, sb.ref_id)
    if (sb.tipo === 'trabajo') {
      await pool.execute(
        `UPDATE turnos_agendados SET estado = 'cancelado'
         WHERE trabajo_id = ? AND tecnico_id = ? AND estado IN ('agendado', 'en_curso')`, [sb.ref_id, sb.tecnico_id])
    }
    if (a.zona_id && fecha && a.franja) {
      reemplazo = await reservar({
        zonaId: a.zona_id, propiedadId: a.propiedad_id, fecha, franja: a.franja, hora: a.hora, dur, tipoTrabajoId: a.tipo_trabajo_id,
        excluirId: sb.tecnico_id, para: sb.tipo, tipo: sb.tipo,
      }, async (t) => {
        if (!t) return null
        if (sb.tipo === 'trabajo') {
          await pool.execute(
            `INSERT INTO turnos_agendados (trabajo_id, tecnico_id, fecha, franja, hora, duracion_min, horas_asignadas) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [sb.ref_id, t.tecnico_id, fecha, a.franja, t.hora, dur, Math.min(dur / 60, 99.99)])
        }
        return sb.ref_id
      }).catch(() => null)
    }
    if (sb.tipo === 'visita') {
      await pool.execute(
        `UPDATE visitas_tecnicas SET tecnico_asignado_id = ?, estado = ? WHERE id = ?`,
        [reemplazo?.tecnico_id || null, reemplazo ? a.estado : 'pendiente', sb.ref_id])
    } else {
      await pool.execute(`UPDATE trabajos_cliente SET tecnico_id = ? WHERE id = ?`, [reemplazo?.tecnico_id || null, sb.ref_id])
    }
    if (reemplazo) {
      await notificar(reemplazo.tecnico_id,
        sb.tipo === 'visita' ? 'Nueva visita asignada' : 'Nuevo trabajo asignado',
        `Te asignaron "${a.titulo}" (${a.lugar}) el ${fecha} a las ${reemplazo.hora}.`, sb.tipo, sb.ref_id)
    } else {
      await notificarAdmins(
        sb.tipo === 'visita' ? 'Visita sin técnico' : 'Trabajo sin técnico',
        `"${a.titulo}" (${a.lugar}) quedó sin técnico: no hay otro disponible ese día. Reasignalo o reprogramalo.`,
        sb.tipo, sb.ref_id)
    }
  }

  await pool.execute(
    `UPDATE solicitudes_baja SET estado = ?, respuesta = ?, respondido_por = ?, respondido_at = NOW() WHERE id = ?`,
    [aceptar ? 'aceptada' : 'rechazada', respuesta, req.user.id, sb.id])

  const titulo = a?.titulo || (sb.tipo === 'visita' ? 'la visita' : 'el trabajo')
  await notificar(
    sb.tecnico_id,
    aceptar ? 'Pedido de baja aceptado' : 'Pedido de baja rechazado',
    aceptar
      ? `Ya no tenés asignado "${titulo}".${respuesta ? ` ${respuesta}` : ''}`
      : `Seguís a cargo de "${titulo}".${respuesta ? ` Motivo: ${respuesta}` : ''}`,
    sb.tipo, sb.ref_id)

  res.json({ ok: true, estado: aceptar ? 'aceptada' : 'rechazada', reasignado_a: reemplazo?.nombre || null })
}
