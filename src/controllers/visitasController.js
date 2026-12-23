// src/controllers/visitasController.js
import pool from '../utils/db.js'
import { turnosLibres, reservar, liberar, cerrar, proximoTurno, fechaTexto, configAgenda, fechaNoPermitida, esFecha, anticipacionDe } from '../utils/agenda.js'
import { getSemanaCiclo } from './scheduleMLController.js'
import { buscarAsignacion, moverTurno, pedirOtroTurno } from '../utils/reasignar.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

// ── HELPERS DE FECHA (evitan corrimiento de día por UTC) ───────────────────────
// new Date('YYYY-MM-DD') se interpreta como medianoche UTC. En servidores con
// zona horaria negativa (ej. Argentina, UTC-3) eso puede caer en el día anterior
// al leerlo con .getDay()/.getDate() en hora local, salteando días por error.
// Estos helpers trabajan siempre con año/mes/día explícitos, sin pasar por UTC.
function parseFechaLocal(fechaStr) {
  const [y, m, d] = fechaStr.split('-').map(Number)
  return new Date(y, m - 1, d)
}

// ── DISPONIBILIDAD ────────────────────────────────────────────────────────────

/**
 * Calcula si un técnico va a ML en una fecha dada
 */
export async function tecnicoEnML(tecnicoId, fecha) {
  // Día suelto asignado a mano (fuera de la rotación)
  const [[puntual]] = await pool.execute(
    `SELECT id FROM schedule_mercadolibre
     WHERE tecnico_id = ? AND activo = 1 AND es_bucle = 0 AND fecha = ? LIMIT 1`,
    [tecnicoId, String(fecha).slice(0, 10)]
  )
  if (puntual) return true

  const d = parseFechaLocal(fecha)
  const diaSem = d.getDay() // 1=lun...5=vie
  if (diaSem === 0 || diaSem === 6) return false
  // Misma numeración continua de semanas que usa la rotación (antes acá
  // había quedado la vieja, por día del mes, y no coincidía)
  const semana = getSemanaCiclo(d.getFullYear(), d.getMonth(), d.getDate())

  const [[row]] = await pool.execute(
    `SELECT id FROM schedule_mercadolibre
     WHERE tecnico_id = ? AND es_bucle = 1 AND semana_del_mes = ? AND dia_semana = ? AND activo = 1 LIMIT 1`,
    [tecnicoId, semana, diaSem]
  )
  return !!row
}

// Administración puede elegir el técnico a mano; al cliente no se le hace caso
export const tecnicoElegido = (req, id) => (['admin', 'superadmin'].includes(req.user.rol) && Number(id) ? Number(id) : null)

const mayus = (t) => t.charAt(0).toUpperCase() + t.slice(1)

// La casa que mandó la app, solo si es de ese cliente (o si es del equipo)
export async function propiedadVisible(id, user) {
  if (!Number(id)) return null
  const [[p]] = await pool.query(`SELECT p.id, c.user_id FROM propiedades p JOIN clientes c ON c.id = p.cliente_id WHERE p.id = ?`, [Number(id)])
  return p && (user.rol !== 'user' || p.user_id === user.id) ? p.id : null
}

/**
 * GET /api/visitas/disponibilidad?zona_id=X&propiedad_id=&desde=YYYY-MM-DD&hasta=YYYY-MM-DD&tipo_trabajo_id=
 * Días de relevamiento con lugar: [{ fecha, franja, disponible, horas: ['08:00', ...] }]
 */
export async function getDisponibilidad(req, res) {
  const { zona_id, propiedad_id, desde, hasta, tipo_trabajo_id } = req.query
  const soloId = tecnicoElegido(req, req.query.tecnico_id)
  if ((!zona_id && !soloId) || !esFecha(desde) || !esFecha(hasta)) {
    return res.status(400).json({ error: 'zona_id, desde y hasta son requeridos' })
  }
  const { durVisita } = await configAgenda()
  res.json(await turnosLibres({
    soloId, zonaId: zona_id, propiedadId: await propiedadVisible(propiedad_id, req.user), desde, hasta, dur: durVisita, tipoTrabajoId: tipo_trabajo_id, para: 'visita', esCliente: req.user.rol === 'user', antMin: await anticipacionDe(req.user.id),
  }))
}

// ── VISITAS ───────────────────────────────────────────────────────────────────

export async function listVisitas(req, res) {
  const { estado, tecnico_id, desde, hasta } = req.query
  let sql = `SELECT v.*, p.nombre as propiedad_nombre, p.direccion, p.lat, p.lng, (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final, (SELECT cf.telefono FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final_telefono,
             u.nombre as cliente_nombre, t.nombre as tecnico_nombre,
             z.nombre as zona_nombre, h.nombre as habitacion_nombre, ttv.nombre as tipo_trabajo_nombre, ttv.icono as tipo_trabajo_icono
             FROM visitas_tecnicas v
             JOIN propiedades p ON p.id = v.propiedad_id
             JOIN clientes c ON c.id = v.cliente_id
             JOIN users u ON u.id = c.user_id
             LEFT JOIN users t ON t.id = v.tecnico_asignado_id
             LEFT JOIN zonas z ON z.id = v.zona_id
             LEFT JOIN habitaciones h ON h.id = v.habitacion_id
             LEFT JOIN tipos_trabajo ttv ON ttv.id = v.tipo_trabajo_id
             WHERE 1=1`
  const params = []

  // El técnico/relevador solo ve sus visitas
  if (['tecnico', 'relevador'].includes(req.user.rol)) {
    sql += ' AND v.tecnico_asignado_id = ?'; params.push(req.user.id)
  }
  if (estado)     { sql += ' AND v.estado = ?';               params.push(estado) }
  if (tecnico_id) { sql += ' AND v.tecnico_asignado_id = ?';  params.push(tecnico_id) }
  if (desde)      { sql += ' AND v.fecha_solicitada >= ?';     params.push(desde) }
  if (hasta)      { sql += ' AND v.fecha_solicitada <= ?';     params.push(hasta) }

  sql += ' ORDER BY v.fecha_solicitada ASC, v.franja ASC'
  const [rows] = await pool.execute(sql, params)
  res.json(rows)
}

export async function getMisVisitas(req, res) {
  const [[cli]] = await pool.execute(
    `SELECT id FROM clientes WHERE user_id = ?`, [req.user.id]
  )
  if (!cli) return res.json([])

  const [rows] = await pool.execute(
    `SELECT v.*, p.nombre as propiedad_nombre, p.direccion, p.lat, p.lng, (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final, (SELECT cf.telefono FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final_telefono,
            t.nombre as tecnico_nombre, z.nombre as zona_nombre, h.nombre as habitacion_nombre, ttv.nombre as tipo_trabajo_nombre, ttv.icono as tipo_trabajo_icono
     FROM visitas_tecnicas v
     JOIN propiedades p ON p.id = v.propiedad_id
     LEFT JOIN users t ON t.id = v.tecnico_asignado_id
     LEFT JOIN zonas z ON z.id = v.zona_id
     LEFT JOIN habitaciones h ON h.id = v.habitacion_id
             LEFT JOIN tipos_trabajo ttv ON ttv.id = v.tipo_trabajo_id
     WHERE v.cliente_id = ?
     ORDER BY v.fecha_solicitada DESC`,
    [cli.id]
  )
  res.json(rows)
}

export async function getVisita(req, res) {
  const [[visita]] = await pool.execute(
    `SELECT v.*, p.nombre as propiedad_nombre, p.direccion, p.lat, p.lng, (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final, (SELECT cf.telefono FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final_telefono, p.zona_id,
            u.nombre as cliente_nombre, c.user_id as cliente_user_id, c.telefono as cliente_telefono, t.nombre as tecnico_nombre,
            z.nombre as zona_nombre, h.nombre as habitacion_nombre, ttv.nombre as tipo_trabajo_nombre, ttv.icono as tipo_trabajo_icono
     FROM visitas_tecnicas v
     JOIN propiedades p ON p.id = v.propiedad_id
     JOIN clientes c ON c.id = v.cliente_id
     JOIN users u ON u.id = c.user_id
     LEFT JOIN users t ON t.id = v.tecnico_asignado_id
     LEFT JOIN zonas z ON z.id = v.zona_id
     LEFT JOIN habitaciones h ON h.id = v.habitacion_id
             LEFT JOIN tipos_trabajo ttv ON ttv.id = v.tipo_trabajo_id
     WHERE v.id = ?`,
    [req.params.id]
  )
  if (!visita) return res.status(404).json({ error: 'Visita no encontrada' })
  if (req.user.rol === 'user' && visita.cliente_user_id !== req.user.id) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  res.json(visita)
}

export async function createVisita(req, res) {
  const { propiedad_id, fecha_solicitada, franja, hora, notas_cliente, habitacion_id, tipo_trabajo_id } = req.body
  // motivo: 'servicio' (un trabajo en una habitación) o 'plano_electrico'
  const motivo = req.body.motivo === 'plano_electrico' ? 'plano_electrico' : 'servicio'

  if (!propiedad_id || !fecha_solicitada || !franja) {
    return res.status(400).json({ error: 'propiedad_id, fecha_solicitada y franja son requeridos' })
  }

  const noPuede = req.user.rol === 'user' ? await fechaNoPermitida(fecha_solicitada, req.user.id) : (esFecha(fecha_solicitada) ? null : 'Fecha inválida')
  if (noPuede) return res.status(400).json({ error: noPuede })
  if (!['mañana', 'tarde'].includes(franja)) return res.status(400).json({ error: 'Franja inválida' })

  // Verificar que la propiedad pertenece al cliente
  const [[prop]] = await pool.execute(
    `SELECT p.id, p.zona_id, p.nombre, p.direccion, c.id as cliente_id, c.user_id
     FROM propiedades p JOIN clientes c ON c.id = p.cliente_id
     WHERE p.id = ?`,
    [propiedad_id]
  )
  if (!prop) return res.status(404).json({ error: 'Propiedad no encontrada' })
  if (!['admin', 'superadmin'].includes(req.user.rol) && prop.user_id !== req.user.id) {
    return res.status(403).json({ error: 'Sin permisos' })
  }

  // El cliente dice en qué habitación y qué tipo de trabajo (el trabajo en
  // sí lo arma el sistema después de la visita del técnico)
  let habitacionId = null
  if (habitacion_id) {
    const [[hab]] = await pool.execute(
      `SELECT id FROM habitaciones WHERE id = ? AND propiedad_id = ? AND activo = 1`,
      [habitacion_id, propiedad_id]
    )
    if (!hab) return res.status(400).json({ error: 'Esa habitación no es de este lugar' })
    habitacionId = hab.id
  }
  let tipoTrabajoId = Number(tipo_trabajo_id) || null
  if (motivo === 'plano_electrico' && !tipoTrabajoId) {
    const [[elec]] = await pool.execute(
      `SELECT id FROM tipos_trabajo WHERE activo = 1 AND (nombre LIKE '%léctric%' OR nombre LIKE '%lectric%') ORDER BY id LIMIT 1`
    )
    tipoTrabajoId = elec?.id || null
  }

  // Técnico y hora: automático, o el que eligió administración (queda reservado)
  const { durVisita } = await configAgenda()
  const soloId = tecnicoElegido(req, req.body.tecnico_id)
  let visitaId = null
  const op = {
    soloId,
    zonaId: prop.zona_id, propiedadId: prop.id, fecha: fecha_solicitada, franja, hora, dur: durVisita, tipoTrabajoId, para: 'visita', tipo: 'visita',
  }
  const tecnico = await reservar(op, async (t) => {
    // Pidió una hora puntual y alguien se la ganó: que elija otra
    if (!t && (hora || soloId)) return null
    const [r] = await pool.execute(
      `INSERT INTO visitas_tecnicas
       (propiedad_id, habitacion_id, tipo_trabajo_id, motivo, cliente_id, zona_id, fecha_solicitada, franja, hora, duracion_min, tecnico_asignado_id, notas_cliente)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [propiedad_id, habitacionId, tipoTrabajoId, motivo, prop.cliente_id, prop.zona_id, fecha_solicitada, franja,
       t?.hora || null, durVisita, t?.tecnico_id || null, notas_cliente || null])
    visitaId = r.insertId
    return visitaId
  })
  if (!visitaId && soloId) return res.status(409).json({ error: op.motivo ? `No se puede: ${op.motivo}` : 'Ese técnico no está libre en ese horario', motivo: op.motivo || null, ocupado: true })
  if (!visitaId) {
    const prox = await proximoTurno({ zonaId: prop.zona_id, propiedadId: prop.id, dur: durVisita, tipoTrabajoId, para: 'visita', esCliente: req.user.rol === 'user', antMin: await anticipacionDe(req.user.id) }, fecha_solicitada, hora)
    return res.status(409).json({ error: `Ese horario ya no está libre.${prox ? ` El próximo es el ${fechaTexto(prox.fecha)} a las ${prox.hora}.` : ' Elegí otro.'}`, proximo: prox })
  }
  const cuando = `${fechaTexto(fecha_solicitada)} ${tecnico?.hora ? `a las ${tecnico.hora}` : `a la ${franja}`}`

  // Notificar al cliente (aunque la haya pedido administración por él)
  await notificar(
    prop.user_id,
    'Visita solicitada',
    tecnico
      ? `Tu visita del ${cuando} fue confirmada. Técnico asignado: ${tecnico.nombre}`
      : `Tu visita del ${cuando} está pendiente de asignación.`,
    'visita',
    visitaId
  )

  // Notificar a admins
  const va = tecnico ? `. Va ${tecnico.nombre}.` : '. Falta asignarle un técnico.'
  await notificarAdmins(
    motivo === 'plano_electrico' ? 'Pedido de plano eléctrico' : 'Nueva solicitud de visita',
    motivo === 'plano_electrico'
      ? `Un cliente pidió el plano eléctrico de ${prop.nombre} para el ${cuando}${va}`
      : `${prop.nombre}: ${cuando}${va}`,
    'visita',
    visitaId
  )

  // Si hay técnico asignado, notificarlo
  if (tecnico) {
    await notificar(
      tecnico.tecnico_id,
      'Nueva visita asignada',
      `${mayus(cuando)}: ${prop.nombre}, ${prop.direccion}.`,
      'visita',
      visitaId
    )
  }

  res.status(201).json({ id: visitaId, hora: tecnico?.hora || null, tecnico_asignado: tecnico ? { tecnico_id: tecnico.tecnico_id, nombre: tecnico.nombre } : null, ok: true })
}

export async function updateVisita(req, res) {
  const { estado, tecnico_asignado_id, fecha_confirmada, franja_confirmada, hora, notas_admin, forzar } = req.body

  const [[visita]] = await pool.execute(
    `SELECT v.*, DATE_FORMAT(COALESCE(v.fecha_confirmada, v.fecha_solicitada), '%Y-%m-%d') AS fecha_txt, c.user_id FROM visitas_tecnicas v
     JOIN clientes c ON c.id = v.cliente_id WHERE v.id = ?`,
    [req.params.id]
  )
  if (!visita) return res.status(404).json({ error: 'No encontrada' })
  // El técnico no maneja asignaciones: solo toca sus visitas y no las reasigna
  if (['tecnico', 'relevador'].includes(req.user.rol) &&
      (visita.tecnico_asignado_id !== req.user.id || tecnico_asignado_id || fecha_confirmada || franja_confirmada || hora)) {
    return res.status(403).json({ error: 'Sin permisos' })
  }

  // Cambió el técnico, el día o la hora: se mueve en la agenda. Si ese técnico
  // no está libre se avisa, y administración puede asignarlo igual (forzar).
  let horaFinal = visita.hora
  const tecFinal = Number(tecnico_asignado_id) || visita.tecnico_asignado_id
  const mueve = (tecnico_asignado_id && Number(tecnico_asignado_id) !== visita.tecnico_asignado_id) || fecha_confirmada || franja_confirmada || hora
  if (estado === 'cancelada') await liberar('visita', visita.id)
  else if (estado === 'realizada') await cerrar('visita', visita.id)
  else if (mueve && tecFinal) {
    const [antes] = await pool.query(`SELECT tecnico_id, fecha, desde, hasta, tipo, ref_id FROM agenda_bloques WHERE tipo = 'visita' AND ref_id = ?`, [visita.id])
    await liberar('visita', visita.id)
    const franjaNueva = franja_confirmada || visita.franja_confirmada || visita.franja
    const op = {
      soloId: tecFinal, zonaId: visita.zona_id, propiedadId: visita.propiedad_id, fecha: fecha_confirmada || visita.fecha_txt, franja: franjaNueva,
      hora: hora || (franja_confirmada && franja_confirmada !== visita.franja ? null : visita.hora),
      dur: visita.duracion_min || (await configAgenda()).durVisita, para: 'visita', tipo: 'visita', forzar: !!forzar && req.user.rol === 'superadmin',
    }
    const r = await reservar(op, async (t) => (t ? visita.id : null))
    if (!r) {
      if (antes.length) await pool.query(`INSERT INTO agenda_bloques (tecnico_id, fecha, desde, hasta, tipo, ref_id) VALUES ?`, [antes.map(b => Object.values(b))])
      return res.status(409).json({ error: op.motivo ? `No se puede: ${op.motivo}` : 'Ese técnico no está libre en ese horario', motivo: op.motivo || null, ocupado: true })
    }
    horaFinal = r.hora
  }

  await pool.execute(
    `UPDATE visitas_tecnicas SET estado=?, hora=?, tecnico_asignado_id=?,
     fecha_confirmada=?, franja_confirmada=?, notas_admin=?, reprogramar_desde=NULL WHERE id=?`,
    [estado || (visita.estado === 'reprogramar' && mueve && tecFinal ? 'confirmada' : visita.estado), horaFinal || null, tecnico_asignado_id || visita.tecnico_asignado_id,
     fecha_confirmada || visita.fecha_confirmada,
     franja_confirmada || visita.franja_confirmada,
     notas_admin || visita.notas_admin, req.params.id]
  )

  // Avisar al técnico si administración le asignó la visita
  if (tecnico_asignado_id && Number(tecnico_asignado_id) !== visita.tecnico_asignado_id) {
    await notificar(Number(tecnico_asignado_id), 'Nueva visita asignada', 'Te asignaron una visita. Mirala en Mi trabajo.', 'visita', visita.id)
  }

  // Cambió el día o la hora: se enteran los dos
  const nuevaFecha = String(fecha_confirmada || visita.fecha_txt).slice(0, 10)
  if (!['cancelada', 'realizada'].includes(estado) && (nuevaFecha !== visita.fecha_txt || (hora && horaFinal !== visita.hora))) {
    const txt = `Ahora es el ${fechaTexto(nuevaFecha)}${horaFinal ? ` a las ${horaFinal}` : ''}.`
    await notificar(visita.user_id, 'Cambió el día de tu visita', txt, 'visita', visita.id)
    if (tecFinal === visita.tecnico_asignado_id && tecFinal !== req.user.id) await notificar(tecFinal, 'Se movió una visita', txt, 'visita', visita.id)
  }

  // Notificar al cliente si cambia estado
  if (estado && estado !== visita.estado) {
    const msgs = {
      confirmada: `Tu visita del ${fechaTexto(visita.fecha_txt)} fue confirmada.`,
      cancelada:  `Tu visita del ${fechaTexto(visita.fecha_txt)} fue cancelada. Podés solicitar una nueva.`,
      realizada:  `Tu visita fue marcada como realizada. Pronto recibirás el presupuesto.`,
    }
    if (msgs[estado]) {
      await notificar(visita.user_id, 'Actualización de visita', msgs[estado], 'visita', visita.id)
    }
  }

  res.json({ ok: true })
}

// POST /api/visitas/:id/elegir-turno { fecha, franja, hora } — el cliente elige el
// día nuevo (porque no pudimos ir) o cambia el que tenía, con anticipación
export async function elegirTurno(req, res) {
  const a = await buscarAsignacion('visita', Number(req.params.id) || 0)
  if (!a || (a.user_id !== req.user.id && !['admin', 'superadmin'].includes(req.user.rol))) return res.status(404).json({ error: 'No encontrada' })
  if (!a.activa && a.estado !== 'reprogramar') return res.status(400).json({ error: 'Esa visita ya no se puede cambiar' })
  const r = await moverTurno(a, req)
  res.status(r.status || 200).json(r.error ? { error: r.error, proximo: r.proximo } : r)
}

// POST /api/visitas/:id/pedir-otro-turno — administración: que elija el cliente
export async function pedirReprogramar(req, res) {
  const a = await buscarAsignacion('visita', Number(req.params.id) || 0)
  if (!a?.activa) return res.status(404).json({ error: 'No encontrada' })
  await pedirOtroTurno(a, 'Hay que cambiar el día.')
  if (a.tecnico_id) await notificar(a.tecnico_id, 'Se movió una visita', `La visita en "${a.lugar}" pasa a otro día y ya no la tenés.`, 'visita', a.id)
  res.json({ ok: true })
}
