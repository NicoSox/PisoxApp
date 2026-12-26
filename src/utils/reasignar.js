// src/utils/reasignar.js
// ─────────────────────────────────────────────────────────────────────────────
// Qué pasa cuando el técnico no puede ir (dic 2026):
//   1. Se busca otro técnico para el mismo día y la misma hora. Si hay, va ese:
//      para el cliente no cambia nada.
//   2. Si no hay nadie, el cliente elige otro turno desde su app (se le propone
//      el más próximo). Si no contesta, se le recuerda y se avisa a administración.
// ─────────────────────────────────────────────────────────────────────────────
import pool from './db.js'
import { reservar, liberar, proximoTurno, fechaTexto, ahora, aMin, configAgenda, esFecha, fechaNoPermitida } from './agenda.js'
import { notificar, notificarAdmins } from '../services/pushService.js'
import { acomodar } from './equipo.js'

const VISITA_ACTIVA  = ['pendiente', 'confirmada']
const TRABAJO_ACTIVO = ['aprobado', 'agendado', 'en_curso']

export async function buscarAsignacion(tipo, refId) {
  if (tipo === 'visita') {
    const [[v]] = await pool.execute(
      `SELECT v.id, v.estado, v.tecnico_asignado_id AS tecnico_id, DATE_FORMAT(COALESCE(v.fecha_confirmada, v.fecha_solicitada), '%Y-%m-%d') AS fecha,
              COALESCE(v.franja_confirmada, v.franja) AS franja, v.hora, v.duracion_min AS dur, p.zona_id, v.propiedad_id, v.tipo_trabajo_id,
              COALESCE(tt.nombre, 'Visita técnica') AS titulo, p.nombre AS lugar, c.user_id
       FROM visitas_tecnicas v JOIN propiedades p ON p.id = v.propiedad_id JOIN clientes c ON c.id = v.cliente_id
       LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id WHERE v.id = ?`, [refId])
    return v ? { ...v, tipo, activa: VISITA_ACTIVA.includes(v.estado) } : null
  }
  const [[t]] = await pool.execute(
    `SELECT tc.id, tc.estado, tc.tecnico_id, DATE_FORMAT(tc.fecha_inicio, '%Y-%m-%d') AS fecha, tc.titulo, p.nombre AS lugar, p.zona_id, tc.propiedad_id, tc.tipo_trabajo_id, c.user_id,
            (SELECT ta.franja FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) AS franja,
            (SELECT ta.hora FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) AS hora,
            ROUND(tc.horas_estimadas * 60) AS dur
     FROM trabajos_cliente tc JOIN propiedades p ON p.id = tc.propiedad_id JOIN clientes c ON c.id = tc.cliente_id WHERE tc.id = ?`, [refId])
  return t ? { ...t, tipo, activa: TRABAJO_ACTIVO.includes(t.estado) } : null
}

// Horas que faltan para ese turno (negativo si ya pasó, null si no tiene fecha)
export async function horasPara(a) {
  if (!a?.fecha) return null
  const cfg = await configAgenda(), hoy = ahora()
  const min = aMin(a.hora) ?? cfg.franjas[a.franja === 'tarde' ? 'tarde' : 'mañana'][0]
  const dias = Math.round((Date.parse(`${a.fecha}T00:00:00Z`) - Date.parse(`${hoy.fecha}T00:00:00Z`)) / 86400000)
  return Math.round((dias * 1440 + min - hoy.min) / 6) / 10
}

export async function numeroConfig(clave, def) {
  const [[c]] = await pool.query(`SELECT valor FROM configuracion WHERE clave = ?`, [clave])
  const n = parseFloat(String(c?.valor ?? '').replace(',', '.'))
  return Number.isFinite(n) && n >= 0 ? n : def
}

const cancelarTurnos = (id) => pool.query(`UPDATE turnos_agendados SET estado = 'cancelado' WHERE trabajo_id = ? AND estado IN ('agendado', 'en_curso')`, [id])
const duracion = async (a) => Number(a.dur) || (a.tipo === 'visita' ? (await configAgenda()).durVisita : 60)

// Deja escrito el turno nuevo de una visita o un trabajo
async function escribir(a, t, fecha, franja, dur) {
  if (a.tipo === 'visita') {
    await pool.query(`UPDATE visitas_tecnicas SET tecnico_asignado_id = ?, fecha_confirmada = ?, franja_confirmada = ?, hora = ?, duracion_min = ?, estado = 'confirmada', reprogramar_desde = NULL WHERE id = ?`, [t.tecnico_id, fecha, franja, t.hora, dur, a.id])
  } else {
    await cancelarTurnos(a.id)
    await pool.query(`INSERT INTO turnos_agendados (trabajo_id, tecnico_id, fecha, franja, hora, duracion_min, horas_asignadas) VALUES (?, ?, ?, ?, ?, ?, ?)`, [a.id, t.tecnico_id, fecha, franja, t.hora, dur, Math.min(dur / 60, 99.99)])
    await pool.query(`UPDATE trabajos_cliente SET tecnico_id = ?, fecha_inicio = ?, estado = 'agendado', motivo_reprogramacion = NULL, reprogramar_desde = NULL WHERE id = ?`, [t.tecnico_id, fecha, a.id])
  }
  return a.id
}

/** El cliente (o administración) tiene que elegir otro día. Devuelve el turno más próximo. */
export async function pedirOtroTurno(a, motivo = 'No tenemos técnico disponible ese día.') {
  await liberar(a.tipo, a.id)
  if (a.tipo === 'visita') await pool.query(`UPDATE visitas_tecnicas SET estado = 'reprogramar', tecnico_asignado_id = NULL, hora = NULL, reprogramar_desde = UTC_TIMESTAMP() WHERE id = ?`, [a.id])
  else {
    await cancelarTurnos(a.id)
    // 'aprobado' = falta elegir el día: también lo entienden las apps viejas
    await pool.query(`UPDATE trabajos_cliente SET estado = 'aprobado', tecnico_id = NULL, fecha_inicio = NULL, motivo_reprogramacion = ?, reprogramar_desde = UTC_TIMESTAMP() WHERE id = ?`, [motivo.slice(0, 250), a.id])
  }
  await acomodar(a.tipo, a.id)
  const prox = a.zona_id ? await proximoTurno({ zonaId: a.zona_id, propiedadId: a.propiedad_id, dur: await duracion(a), tipoTrabajoId: a.tipo_trabajo_id, para: a.tipo, esCliente: true }, ahora().fecha).catch(() => null) : null
  await notificar(a.user_id, 'Necesitamos cambiar tu turno', `${motivo} Elegí otro día para "${a.titulo}".${prox ? ` El más próximo es el ${fechaTexto(prox.fecha)} a las ${prox.hora}.` : ''}`, a.tipo, a.id)
  return prox
}

/** El técnico no va: otro en su lugar, o que el cliente elija otro turno. */
export async function reasignar(a, { excluirId, quien = 'El técnico' }) {
  const dur = await duracion(a), faltan = await horasPara(a)
  // Ni él ni los que ya dijeron que no pueden con este mismo turno
  const [no] = await pool.query(`SELECT DISTINCT tecnico_id FROM solicitudes_baja WHERE tipo = ? AND ref_id = ? AND estado <> 'rechazada'`, [a.tipo, a.id])
  await liberar(a.tipo, a.id)
  let nuevo = null
  if (a.zona_id && a.fecha && a.franja && faltan > 0) {
    nuevo = await reservar({ zonaId: a.zona_id, propiedadId: a.propiedad_id, fecha: a.fecha, franja: a.franja, hora: a.hora, dur, tipoTrabajoId: a.tipo_trabajo_id, excluirId: [excluirId, ...no.map(x => x.tecnico_id)], para: a.tipo, tipo: a.tipo },
      async (t) => (t ? escribir(a, t, a.fecha, a.franja, dur) : null)).catch(() => null)
  }
  if (nuevo) {
    await acomodar(a.tipo, a.id)
    const cuando = `${fechaTexto(a.fecha)} a las ${nuevo.hora}`
    await notificar(nuevo.tecnico_id, a.tipo === 'visita' ? 'Nueva visita asignada' : 'Nuevo trabajo asignado', `Te asignaron "${a.titulo}" (${a.lugar}) el ${cuando}.`, a.tipo, a.id)
    // Mismo día y hora: solo se le dice quién va a tocar la puerta
    await notificar(a.user_id, 'Tu turno sigue en pie', `El ${cuando} va ${nuevo.nombre}.`, a.tipo, a.id)
    await notificarAdmins('Turno cubierto', `${quien} no puede hacer "${a.titulo}" (${a.lugar}). Va ${nuevo.nombre}, mismo día y hora.`, a.tipo, a.id)
    return { nuevo, prox: null }
  }
  const prox = await pedirOtroTurno(a)
  await notificarAdmins('El cliente tiene que elegir otro día', `${quien} no puede hacer "${a.titulo}" (${a.lugar}) y no hay otro libre a esa hora. Ya le pedimos al cliente que elija; si preferís, dáselo vos.`, a.tipo, a.id)
  return { nuevo: null, prox }
}

/** Cambia el turno a otro día y hora. Si no hay lugar deja todo como estaba y devuelve null. */
export async function cambiarTurno(a, { fecha, franja, hora }) {
  const dur = await duracion(a)
  const [antes] = await pool.query(`SELECT tecnico_id, fecha, desde, hasta, tipo, ref_id FROM agenda_bloques WHERE tipo = ? AND ref_id = ?`, [a.tipo, a.id])
  await liberar(a.tipo, a.id)
  const op = { zonaId: a.zona_id, propiedadId: a.propiedad_id, fecha, franja, hora, dur, tipoTrabajoId: a.tipo_trabajo_id, prefiereId: a.tecnico_id, para: a.tipo, tipo: a.tipo }
  let t = null
  try { t = await reservar(op, async (x) => (x ? escribir(a, x, fecha, franja, dur) : null)) } finally {
    if (!t && antes.length) await pool.query(`INSERT INTO agenda_bloques (tecnico_id, fecha, desde, hasta, tipo, ref_id) VALUES ?`, [antes.map(b => Object.values(b))])
  }
  if (!t) return null
  await acomodar(a.tipo, a.id)
  const cuando = `${fechaTexto(fecha)} a las ${t.hora}`
  await notificar(t.tecnico_id, a.tecnico_id === t.tecnico_id ? 'Se movió un turno' : 'Nuevo trabajo asignado', `"${a.titulo}" (${a.lugar}): ${cuando}.`, a.tipo, a.id)
  if (a.tecnico_id && a.tecnico_id !== t.tecnico_id) await notificar(a.tecnico_id, 'Se movió un turno', `"${a.titulo}" (${a.lugar}) pasó a otro día y ya no lo tenés.`, a.tipo, a.id)
  await notificar(a.user_id, 'Turno confirmado', `"${a.titulo}": ${cuando}. Va ${t.nombre}.`, a.tipo, a.id)
  await notificarAdmins('Turno cambiado', `"${a.titulo}" (${a.lugar}) pasó al ${cuando}. Va ${t.nombre}.`, a.tipo, a.id)
  return t
}

/** Lo pide el cliente (o administración) desde la app: controla la fecha y mueve. */
export async function moverTurno(a, req) {
  const { fecha, franja, hora } = req.body, admin = ['admin', 'superadmin'].includes(req.user.rol)
  if (!esFecha(fecha) || !['mañana', 'tarde'].includes(franja) || aMin(hora) == null) return { status: 400, error: 'Elegí día y hora' }
  if (!admin) {
    if (a.activa) {
      const min = await numeroConfig('cambio_cliente_horas', 24), faltan = await horasPara(a)
      if (faltan != null && faltan < min) return { status: 400, error: `El turno se puede cambiar hasta ${min} horas antes. Llamanos y lo vemos.` }
    }
    const no = await fechaNoPermitida(fecha, req.user.id)
    if (no) return { status: 400, error: no }
  }
  const t = await cambiarTurno(a, { fecha, franja, hora })
  if (t) return { ok: true, tecnico: t.nombre, fecha, franja, hora: t.hora }
  const prox = await proximoTurno({ zonaId: a.zona_id, propiedadId: a.propiedad_id, dur: await duracion(a), tipoTrabajoId: a.tipo_trabajo_id, para: a.tipo, esCliente: !admin }, fecha, hora)
  return { status: 409, error: `Ese horario ya no está libre.${prox ? ` El próximo es el ${fechaTexto(prox.fecha)} a las ${prox.hora}.` : ' Elegí otro.'}`, proximo: prox }
}

// Cada tanto: pedidos de técnicos sin responder, y clientes que no eligieron día
export async function vigilarReasignaciones() {
  if (await numeroConfig('reasignar_solo', 1)) {
    const [l] = await pool.query(`SELECT * FROM solicitudes_baja WHERE estado = 'pendiente' AND created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 60 MINUTE) LIMIT 20`)
    for (const sb of l) {
      const a = await buscarAsignacion(sb.tipo, sb.ref_id)
      const [m] = await pool.query(`UPDATE solicitudes_baja SET estado = 'aceptada', respuesta = 'Se resolvió solo', respondido_at = UTC_TIMESTAMP() WHERE id = ? AND estado = 'pendiente'`, [sb.id])
      if (!m.affectedRows || !a?.activa || a.tecnico_id !== sb.tecnico_id) continue
      const [[u]] = await pool.query(`SELECT nombre FROM users WHERE id = ?`, [sb.tecnico_id])
      await reasignar(a, { excluirId: sb.tecnico_id, quien: u?.nombre })
      await notificar(sb.tecnico_id, 'Ya no lo tenés asignado', `Se resolvió "${a.titulo}".`, sb.tipo, sb.ref_id)
    }
  }
  for (const [tipo, tabla, estado, titulo] of [['visita', 'visitas_tecnicas', 'reprogramar', "'tu visita'"], ['trabajo', 'trabajos_cliente', 'aprobado', 't.titulo']]) {
    const [l] = await pool.query(
      `SELECT t.id, ${titulo} AS titulo, c.user_id, u.nombre FROM ${tabla} t JOIN clientes c ON c.id = t.cliente_id JOIN users u ON u.id = c.user_id
       WHERE t.estado = ? AND t.reprogramar_desde < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 24 HOUR) LIMIT 20`, [estado])
    for (const x of l) {
      const [m] = await pool.query(`UPDATE ${tabla} SET reprogramar_desde = NULL WHERE id = ? AND reprogramar_desde IS NOT NULL`, [x.id])
      if (!m.affectedRows) continue
      await notificar(x.user_id, 'Falta elegir el día', `Todavía no elegiste el turno nuevo para ${tipo === 'visita' ? 'tu visita' : `"${x.titulo}"`}. Lleva un minuto.`, tipo, x.id)
      await notificarAdmins('Un cliente no eligió otro día', `Pasaron 24 horas y ${x.nombre} no eligió el turno nuevo. Llamalo o dáselo vos.`, tipo, x.id)
    }
  }
}
