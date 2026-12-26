// src/controllers/trabajosController.js
import { guardarOpinion } from './opinionesController.js'
import { buscarAsignacion, pedirOtroTurno, moverTurno } from '../utils/reasignar.js'
import pool from '../utils/db.js'
import { notificar, notificarAdmins } from '../services/pushService.js'
import { reservar, liberar, cerrar, proximoTurno, fechaTexto, anticipacionDe, fechaNoPermitida, ahora, esFecha } from '../utils/agenda.js'
import { minutosEstimados } from '../utils/duracion.js'
import { leerLista } from '../utils/precios.js'
import { prepararTrabajo, sumarMeses, hoyLocal, soloFecha, esStaff, esAdmin } from '../utils/garantia.js'
import { leerFirmaSello } from './firmaSelloController.js'
import { firmaDeDocumento } from '../utils/firmas.js'
import { leerConformidad, guardarConformidad, firmarDespues, leerFirmado, firmaPendiente, pedirFirma } from '../utils/conformidad.js'
import { programar } from '../utils/mantenimiento.js'
import { acomodar, fijarReparto, SQL_ACOMPANAN, SQL_VOY } from '../utils/equipo.js'
import crypto from 'crypto'

const API_URL   = process.env.API_URL || ''
const UPLOAD_DIR = process.env.UPLOAD_DIR || 'uploads'

export async function listTrabajos(req, res) {
  const { propiedad_id, cliente_id, tecnico_id, estado } = req.query
  let sql = `SELECT tc.*,
             (SELECT ta.hora FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) as hora,
             (SELECT ta.franja FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) as franja,
             p.nombre as propiedad_nombre, p.direccion, (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final,
             tt.nombre as tipo_trabajo, tt.icono,
             st.nombre as subtipo_trabajo, st.garantia_meses,
             u.nombre as tecnico_nombre, ${SQL_ACOMPANAN('trabajo', 'tc.id')} AS acompanan,
             cu.nombre as cliente_nombre
             FROM trabajos_cliente tc
             JOIN propiedades p ON p.id = tc.propiedad_id
             LEFT JOIN tipos_trabajo tt ON tt.id = tc.tipo_trabajo_id
             LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
             LEFT JOIN users u ON u.id = tc.tecnico_id
             JOIN clientes c ON c.id = tc.cliente_id
             JOIN users cu ON cu.id = c.user_id
             WHERE 1=1`
  const params = []

  if (req.user.rol === 'tecnico') {
    // Lo que lleva y a lo que acompaña
    sql += ` AND (tc.tecnico_id = ? OR ${SQL_VOY('trabajo', 'tc.id')})`; params.push(req.user.id, req.user.id)
  }
  if (propiedad_id) { sql += ' AND tc.propiedad_id = ?'; params.push(propiedad_id) }
  if (cliente_id)   { sql += ' AND tc.cliente_id = ?';   params.push(cliente_id) }
  if (tecnico_id)   { sql += ' AND tc.tecnico_id = ?';   params.push(tecnico_id) }
  if (estado)       { sql += ' AND tc.estado = ?';       params.push(estado) }

  sql += ' ORDER BY tc.created_at DESC'
  const [rows] = await pool.execute(sql, params)
  if (!esAdmin(req.user)) for (const t of rows) { delete t.precio; delete t.cobro_cerrado; delete t.reparto_base }
  res.json(rows)
}

export async function getMisTrabajos(req, res) {
  const [[cli]] = await pool.execute(
    `SELECT id FROM clientes WHERE user_id = ?`, [req.user.id]
  )
  if (!cli) return res.json([])

  const { propiedad_id, habitacion_id, tipo_trabajo_id, entidad_id } = req.query
  let sql = `SELECT tc.*,
             (SELECT ta.hora FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) as hora,
             (SELECT ta.franja FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) as franja,
             p.nombre as propiedad_nombre, p.direccion, p.tipo as propiedad_tipo,
             tt.nombre as tipo_trabajo, tt.icono,
             st.nombre as subtipo_trabajo,
             h.nombre as habitacion_nombre, e.nombre as entidad_nombre,
             u.nombre as tecnico_nombre, ${SQL_ACOMPANAN('trabajo', 'tc.id')} AS acompanan
             FROM trabajos_cliente tc
             JOIN propiedades p ON p.id = tc.propiedad_id
             LEFT JOIN tipos_trabajo tt ON tt.id = tc.tipo_trabajo_id
             LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
             LEFT JOIN habitaciones h ON h.id = tc.habitacion_id
             LEFT JOIN entidades e ON e.id = tc.entidad_id
             LEFT JOIN users u ON u.id = tc.tecnico_id
             WHERE tc.cliente_id = ?`
  const params = [cli.id]

  if (propiedad_id)    { sql += ' AND tc.propiedad_id = ?';    params.push(propiedad_id) }
  if (habitacion_id)   { sql += ' AND tc.habitacion_id = ?';   params.push(habitacion_id) }
  if (tipo_trabajo_id) { sql += ' AND tc.tipo_trabajo_id = ?'; params.push(tipo_trabajo_id) }
  if (entidad_id)      { sql += ' AND tc.entidad_id = ?';      params.push(entidad_id) }
  sql += ' ORDER BY COALESCE(tc.fecha_fin, DATE(tc.created_at)) DESC, tc.created_at DESC'

  const [rows] = await pool.execute(sql, params)

  // Garantía calculada en el servidor (vigente / por vencer / vencida),
  // con fechas locales. Antes JSON.parse rompía si mysql ya traía el array.
  rows.forEach(prepararTrabajo)

  res.json(rows)
}

export async function getTrabajo(req, res) {
  const [[tc]] = await pool.execute(
    `SELECT tc.*,
             (SELECT ta.hora FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) as hora,
             (SELECT ta.franja FROM turnos_agendados ta WHERE ta.trabajo_id = tc.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1) as franja,
            p.nombre as propiedad_nombre, p.direccion, p.zona_id, p.lat, p.lng, (SELECT cf.nombre FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final, (SELECT cf.telefono FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) as cliente_final_telefono,
            tt.nombre as tipo_trabajo, tt.icono,
            st.nombre as subtipo_trabajo, st.garantia_meses, st.mantenimiento_meses,
            u.nombre as tecnico_nombre, ${SQL_ACOMPANAN('trabajo', 'tc.id')} AS acompanan,
            cu.nombre as cliente_nombre, c.user_id as cliente_user_id, c.telefono as cliente_telefono,
            pr.numero as presupuesto_numero, pr.total as presupuesto_total,
            pr.notas as presupuesto_notas,
            h.nombre as habitacion_nombre, e.nombre as entidad_nombre, e.foto_perfil_url as entidad_foto
     FROM trabajos_cliente tc
     JOIN propiedades p ON p.id = tc.propiedad_id
     LEFT JOIN tipos_trabajo tt ON tt.id = tc.tipo_trabajo_id
     LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
     LEFT JOIN users u ON u.id = tc.tecnico_id
     JOIN clientes c ON c.id = tc.cliente_id
     JOIN users cu ON cu.id = c.user_id
     LEFT JOIN presupuestos pr ON pr.id = tc.presupuesto_id
     LEFT JOIN habitaciones h ON h.id = tc.habitacion_id
     LEFT JOIN entidades e ON e.id = tc.entidad_id
     WHERE tc.id = ?`,
    [req.params.id]
  )
  if (!tc) return res.status(404).json({ error: 'No encontrado' })

  if (req.user.rol === 'user' && tc.cliente_user_id !== req.user.id) {
    return res.status(403).json({ error: 'Sin permisos' })
  }

  prepararTrabajo(tc)

  // Planos entregados con este trabajo (instalación eléctrica, plano pedido)
  const [planos] = await pool.execute(
    `SELECT id, titulo, tipo, archivo_url, es_pdf, visible_cliente, datos IS NOT NULL AS dibujado, created_at FROM planos
     WHERE trabajo_id = ? AND activo = 1 ${req.user.rol === 'user' ? 'AND visible_cliente = 1' : ''} ORDER BY created_at DESC`,
    [tc.id]
  ).catch(() => [[]])
  tc.planos = planos
  tc.conformidad = await leerFirmado(tc.id, false)
  if (tc.conformidad && !tc.conformidad.firmo_cliente) tc.conformidad.sin_app = !!(await firmaPendiente(tc.id))?.sin_app
  if (!esAdmin(req.user)) { delete tc.precio; delete tc.cobro_cerrado; delete tc.reparto_base; delete tc.reparto_de; delete tc.reparto_manual }
  tc.tiene_certificado = tc.estado === 'completado' && Number(tc.garantia_meses) > 0 && !!tc.garantia_hasta

  res.json(tc)
}

export async function createTrabajo(req, res) {
  const {
    propiedad_id, cliente_id, tecnico_id,
    tipo_trabajo_id, subtipo_trabajo_id,
    visita_id, relevamiento_id, presupuesto_id,
    titulo, descripcion, notas_tecnico,
    foto_portada_url, fotos_adicionales,
    fecha_inicio,
  } = req.body

  if (!propiedad_id || !cliente_id || !titulo) {
    return res.status(400).json({ error: 'propiedad_id, cliente_id y titulo son requeridos' })
  }

  // Obtener garantia_meses del subtipo si existe
  let garantiaMeses = 0
  if (subtipo_trabajo_id) {
    const [[sub]] = await pool.execute(
      `SELECT garantia_meses FROM subtipos_trabajo WHERE id = ?`, [subtipo_trabajo_id]
    )
    garantiaMeses = sub?.garantia_meses || 0
  }

  const [r] = await pool.execute(
    `INSERT INTO trabajos_cliente
     (propiedad_id, cliente_id, tecnico_id, tipo_trabajo_id, subtipo_trabajo_id,
      visita_id, relevamiento_id, presupuesto_id,
      titulo, descripcion, notas_tecnico,
      foto_portada_url, fotos_adicionales,
      fecha_inicio, garantia_meses, estado)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'presupuestado')`,
    [
      propiedad_id, cliente_id, tecnico_id || null,
      tipo_trabajo_id || null, subtipo_trabajo_id || null,
      visita_id || null, relevamiento_id || null, presupuesto_id || null,
      titulo, descripcion || null, notas_tecnico || null,
      foto_portada_url || null,
      fotos_adicionales ? JSON.stringify(fotos_adicionales) : null,
      fecha_inicio || null, garantiaMeses,
    ]
  )

  // Trabajo directo, sin relevamiento ni presupuesto: queda listo para dar turno
  if (req.body.directo) {
    // Sobre un equipo de esa casa (aire, tablero...): queda en su historial
    const [[eq]] = Number(req.body.entidad_id) ? await pool.execute(`SELECT id, habitacion_id FROM entidades WHERE id = ? AND propiedad_id = ? AND activo = 1`, [Number(req.body.entidad_id), propiedad_id]) : [[]]
    const min = await minutosEstimados([], { tipoTrabajoId: Number(tipo_trabajo_id) || null, subtipoTrabajoId: Number(subtipo_trabajo_id) || null })
    await pool.execute(`UPDATE trabajos_cliente SET estado = 'aprobado', horas_estimadas = ?, habitacion_id = ?, entidad_id = ? WHERE id = ?`, [min / 60, eq?.habitacion_id || Number(req.body.habitacion_id) || null, eq?.id || null, r.insertId])
    if (Number(req.body.mantenimiento_id)) await pool.query(`UPDATE mantenimientos SET estado = 'agendado', turno_trabajo_id = ?, visita_id = NULL WHERE id = ? AND propiedad_id = ?`, [r.insertId, Number(req.body.mantenimiento_id), propiedad_id])
  }
  // Ya se hizo: administración dice quiénes fueron, sin avisarles nada
  if (tecnico_id && Array.isArray(req.body.acompanan)) {
    await pool.query(`UPDATE trabajos_cliente SET equipo_manual = 1 WHERE id = ?`, [r.insertId])
    await pool.query(`INSERT IGNORE INTO equipo_trabajo (tipo, ref_id, user_id, acompana, avisado, agregado_por) SELECT 'trabajo', ?, id, 1, 'sin fecha', ? FROM users WHERE id IN (?) AND id <> ? AND rol IN ('tecnico', 'relevador', 'admin', 'superadmin')`,
      [r.insertId, req.user.id, [0, ...req.body.acompanan.map(Number).filter(Boolean).slice(0, 20)], Number(tecnico_id)])
  }
  if (tecnico_id) await acomodar('trabajo', r.insertId)
  res.status(201).json({ id: r.insertId, ok: true })
}

// PATCH /api/trabajos/:id/calificar { puntaje: 1..5, comentario? } — el cliente
export async function calificar(req, res) {
  const [[c]] = await pool.execute(`SELECT id FROM clientes WHERE user_id = ?`, [req.user.id])
  const r = await guardarOpinion({ tipo: 'trabajo', id: req.params.id, clienteId: c?.id, puntaje: req.body.puntaje, comentario: req.body.comentario })
  if (r.error) return res.status(r.status).json({ error: r.error })
  res.json({ ok: true })
}

// GET /api/trabajos/resumen-mes?mes=YYYY-MM — números de la empresa (superadmin)
export async function resumenMes(req, res) {
  const mes = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.mes) ? req.query.mes : ahora().fecha.slice(0, 7)
  const ini = `${mes}-01`
  const [[t]] = await pool.query(
    `SELECT COUNT(*) AS terminados, COALESCE(SUM(p.total), 0) AS facturado, ROUND(AVG(t.puntaje), 1) AS puntaje, COUNT(t.puntaje) AS calificados
     FROM trabajos_cliente t LEFT JOIN presupuestos p ON p.id = t.presupuesto_id
     WHERE t.estado = 'completado' AND t.fecha_fin >= ? AND t.fecha_fin < ? + INTERVAL 1 MONTH`, [ini, ini])
  const [[p]] = await pool.query(
    `SELECT COUNT(*) AS enviados, COALESCE(SUM(t.estado IN ('aprobado','agendado','en_curso','completado','reprogramar')), 0) AS aprobados,
            COALESCE(SUM(t.estado = 'presupuestado'), 0) AS esperando, COALESCE(SUM(CASE WHEN t.estado = 'presupuestado' THEN pr.total ELSE 0 END), 0) AS esperando_total
     FROM presupuestos pr JOIN trabajos_cliente t ON t.presupuesto_id = pr.id
     WHERE pr.estado <> 'borrador' AND pr.fecha >= ? AND pr.fecha < ? + INTERVAL 1 MONTH`, [ini, ini])
  const [tecnicos] = await pool.query(
    `SELECT u.id, u.nombre, COUNT(t.id) AS terminados, ROUND(AVG(t.puntaje), 1) AS puntaje,
            (SELECT COUNT(*) FROM marcas_tecnico m WHERE m.tecnico_id = u.id AND m.evento = 'llegada' AND m.fecha >= ? AND m.fecha < ? + INTERVAL 1 MONTH AND m.en_lugar = 1) AS llegadas_ok,
            (SELECT COUNT(*) FROM marcas_tecnico m WHERE m.tecnico_id = u.id AND m.evento = 'llegada' AND m.fecha >= ? AND m.fecha < ? + INTERVAL 1 MONTH AND m.en_lugar = 0) AS llegadas_lejos
     FROM users u LEFT JOIN trabajos_cliente t ON t.tecnico_id = u.id AND t.estado = 'completado' AND t.fecha_fin >= ? AND t.fecha_fin < ? + INTERVAL 1 MONTH
     WHERE u.rol IN ('tecnico', 'relevador') AND u.activo = 1 GROUP BY u.id, u.nombre ORDER BY terminados DESC, u.nombre`, [ini, ini, ini, ini, ini, ini])
  const [rubros] = await pool.query(
    `SELECT COALESCE(tt.nombre, 'Otros') AS nombre, COUNT(*) AS terminados, COALESCE(SUM(p.total), 0) AS total
     FROM trabajos_cliente t LEFT JOIN tipos_trabajo tt ON tt.id = t.tipo_trabajo_id LEFT JOIN presupuestos p ON p.id = t.presupuesto_id
     WHERE t.estado = 'completado' AND t.fecha_fin >= ? AND t.fecha_fin < ? + INTERVAL 1 MONTH GROUP BY COALESCE(tt.nombre, 'Otros') ORDER BY total DESC, terminados DESC`, [ini, ini])
  const n = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null || k === 'nombre' ? v : Number(v)]))
  res.json({ mes, trabajos: n(t), presupuestos: n(p), tecnicos: tecnicos.map(n), rubros: rubros.map(n) })
}

// GET /api/trabajos/:id/presupuesto — el presupuesto completo, para verlo y
// bajarlo en PDF desde la app del cliente (los borradores no se muestran)
export async function presupuestoDelTrabajo(req, res) {
  const [[p]] = await pool.execute(
    `SELECT pr.*, DATE_FORMAT(pr.fecha, '%Y-%m-%d') AS fecha, c.user_id FROM trabajos_cliente tc
     JOIN clientes c ON c.id = tc.cliente_id JOIN presupuestos pr ON pr.id = tc.presupuesto_id WHERE tc.id = ?`, [req.params.id])
  if (!p || (!esAdmin(req.user) && (p.user_id !== req.user.id || p.estado === 'borrador'))) return res.status(404).json({ error: 'Todavía no hay presupuesto' })
  res.json({
    numero: p.numero, fecha: p.fecha, cliente_nombre: p.cliente_nombre, cliente_telefono: p.cliente_telefono, cliente_domicilio: p.cliente_domicilio,
    mano_obra: leerLista(p.mano_obra), materiales: leerLista(p.materiales), incluir_materiales: p.incluir_materiales, iva_porcentaje: p.iva_porcentaje,
    solicitar_adelanto: p.solicitar_adelanto, porcentaje_adelanto: p.porcentaje_adelanto, notas: p.notas, total: p.total, estado: p.estado,
    firma: await firmaDeDocumento('presupuesto', p.id),
  })
}

export async function updateTrabajo(req, res) {
  const {
    estado, tecnico_id, tipo_trabajo_id, subtipo_trabajo_id,
    titulo, descripcion, notas_tecnico,
    foto_portada_url, fotos_adicionales,
    fecha_inicio, fecha_fin,
  } = req.body

  const [[tc]] = await pool.execute(
    `SELECT tc.*, c.user_id as cliente_user_id
     FROM trabajos_cliente tc
     JOIN clientes c ON c.id = tc.cliente_id
     WHERE tc.id = ?`,
    [req.params.id]
  )
  if (!tc) return res.status(404).json({ error: 'No encontrado' })

  // Solo el técnico asignado o staff puede tocar este trabajo
  if (req.user.rol === 'tecnico' && (tc.tecnico_id !== req.user.id || (tecnico_id && Number(tecnico_id) !== req.user.id))) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  const termina = estado === 'completado' && tc.estado !== 'completado'
  // El técnico empieza y termina lo suyo; aprobar o cancelar es de administración
  if (req.user.rol === 'tecnico' && estado && estado !== tc.estado && !(['agendado', 'en_curso'].includes(tc.estado) && ['en_curso', 'completado'].includes(estado))) {
    return res.status(403).json({ error: 'Ese cambio lo hace administración' })
  }
  // Firman el técnico y el cliente, ahí en el momento
  const conf = termina ? leerConformidad(req.body.conformidad, { exigir: req.user.rol === 'tecnico' }) : { datos: null }
  if (conf.error) return res.status(400).json({ error: conf.error })
  if (estado === 'cancelado') {
    await liberar('trabajo', tc.id)
    await pool.query(`UPDATE turnos_agendados SET estado = 'cancelado' WHERE trabajo_id = ? AND estado IN ('agendado', 'en_curso')`, [tc.id])
  } else if (tecnico_id && Number(tecnico_id) !== tc.tecnico_id) {
    // El turno pasa al técnico nuevo, si está libre (o si administración insiste)
    const [[turno]] = await pool.query(
      `SELECT id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, franja, hora, duracion_min, horas_asignadas FROM turnos_agendados
       WHERE trabajo_id = ? AND estado IN ('agendado', 'en_curso') ORDER BY id DESC LIMIT 1`, [tc.id])
    if (turno) {
      const [antes] = await pool.query(`SELECT tecnico_id, fecha, desde, hasta, tipo, ref_id FROM agenda_bloques WHERE tipo = 'trabajo' AND ref_id = ?`, [tc.id])
      await liberar('trabajo', tc.id)
      const op = {
        soloId: Number(tecnico_id), propiedadId: tc.propiedad_id, fecha: turno.fecha, franja: turno.franja, hora: turno.hora,
        dur: turno.duracion_min || Math.round(Number(turno.horas_asignadas) * 60) || 60, para: 'trabajo', tipo: 'trabajo', forzar: !!req.body.forzar && req.user.rol === 'superadmin',
      }
      const r = await reservar(op, async (t) => {
        if (!t) return null
        await pool.query(`UPDATE turnos_agendados SET tecnico_id = ?, hora = ? WHERE id = ?`, [t.tecnico_id, t.hora, turno.id])
        return tc.id
      })
      if (!r) {
        if (antes.length) await pool.query(`INSERT INTO agenda_bloques (tecnico_id, fecha, desde, hasta, tipo, ref_id) VALUES ?`, [antes.map(b => Object.values(b))])
        return res.status(409).json({ error: op.motivo ? `No se puede: ${op.motivo}` : 'Ese técnico no está libre en ese horario', motivo: op.motivo || null, ocupado: true })
      }
    }
  }
  if (tecnico_id && Number(tecnico_id) !== tc.tecnico_id) {
    await notificar(Number(tecnico_id), 'Nuevo trabajo asignado', `Te asignaron "${tc.titulo}". Miralo en Mi trabajo.`, 'trabajo', tc.id)
  }

  // ── Foto de portada: obligatoria al completar por primera vez, y fija después ──
  // Si el trabajo YA tiene una foto de portada, ignoramos cualquier intento de
  // cambiarla — queda fija representando esa instalación para siempre.
  // Si todavía NO la tiene y se está marcando como completado, exigimos una.
  let fotoPortadaFinal = tc.foto_portada_url
  if (!tc.foto_portada_url) {
    if (estado === 'completado' && !foto_portada_url && !(req.body.ya_hecho && esAdmin(req.user))) {   // lo hecho antes de usar la app puede no tener foto
      return res.status(400).json({
        error: 'Este trabajo todavía no tiene foto de portada. Sacá una foto antes de marcarlo como completado — va a quedar como la imagen representativa de esta instalación.',
      })
    }
    if (foto_portada_url) fotoPortadaFinal = foto_portada_url
  }

  // Calcular garantia_hasta si se marca como completado
  let garantiaHasta = tc.garantia_hasta
  let garantiaMeses = tc.garantia_meses

  // Al completarse: si no mandan la fecha de fin, es hoy (antes, sin
  // fecha_fin el trabajo quedaba sin garantía). La cuenta es con fechas
  // locales: new Date('YYYY-MM-DD') se corría un día en Argentina.
  let fechaFinFinal = fecha_fin || tc.fecha_fin
  if (estado === 'completado' && tc.estado !== 'completado') {
    await cerrar('trabajo', tc.id)
    fechaFinFinal = soloFecha(fecha_fin) || hoyLocal()
    if (subtipo_trabajo_id || tc.subtipo_trabajo_id) {
      const [[sub]] = await pool.execute(
        `SELECT garantia_meses FROM subtipos_trabajo WHERE id = ?`,
        [subtipo_trabajo_id || tc.subtipo_trabajo_id]
      )
      garantiaMeses = sub?.garantia_meses || 0
    }
    garantiaHasta = garantiaMeses > 0 ? sumarMeses(fechaFinFinal, garantiaMeses) : null
  }

  await pool.execute(
    `UPDATE trabajos_cliente SET
     estado=?, tecnico_id=?, tipo_trabajo_id=?, subtipo_trabajo_id=?,
     titulo=?, descripcion=?, notas_tecnico=?,
     foto_portada_url=?, fotos_adicionales=?,
     fecha_inicio=?, fecha_fin=?,
     garantia_meses=?, garantia_hasta=?
     WHERE id=?`,
    [
      estado || tc.estado,
      tecnico_id || tc.tecnico_id,
      tipo_trabajo_id || tc.tipo_trabajo_id,
      subtipo_trabajo_id || tc.subtipo_trabajo_id,
      titulo || tc.titulo,
      descripcion || tc.descripcion,
      notas_tecnico || tc.notas_tecnico,
      fotoPortadaFinal,
      fotos_adicionales ? JSON.stringify(fotos_adicionales) : tc.fotos_adicionales,
      fecha_inicio || tc.fecha_inicio,
      fechaFinFinal || null,
      garantiaMeses, garantiaHasta,
      req.params.id,
    ]
  )

  if (estado !== tc.estado || tecnico_id) await acomodar('trabajo', tc.id, { quien: req.user.id })
  if (termina) await fijarReparto(tc.id).catch(e => console.error('[reparto]', e.message))
  let mantenimiento = null
  if (termina) {
    await guardarConformidad(tc.id, conf.datos, req.user)
    mantenimiento = await programar(tc.id).catch(e => { console.error('[mantenimiento]', e.message); return null })
  }

  // Notificaciones por cambio de estado
  if (estado && estado !== tc.estado) {
    const msgs = {
      aprobado:      '¡Tu presupuesto fue aprobado! Pronto agendaremos el trabajo.',
      agendado:      `Tu trabajo fue agendado. Revisá la fecha en la app.`,
      en_curso:      'El técnico comenzó el trabajo en tu propiedad.',
      completado:    `¡Trabajo completado! ${garantiaMeses > 0 ? `Garantía por ${garantiaMeses} meses.` : ''}`,
      cancelado:     'El trabajo fue cancelado. Contactanos para más información.',
    }
    // Si no firmó, el aviso de terminado es el que le pide la firma
    const falta = termina ? await firmaPendiente(tc.id) : null
    if (falta && !falta.no_quiso && !falta.sin_app) await pedirFirma(falta)
    else if (msgs[estado]) {
      await notificar(tc.cliente_user_id, 'Actualización de trabajo', msgs[estado], 'trabajo', tc.id)
    }
  }

  res.json({ ok: true, mantenimiento })
}

// GET /api/trabajos/:id/conformidad — con las firmas, para el comprobante
export async function getConformidad(req, res) {
  const [[t]] = await pool.query(
    `SELECT t.id, t.titulo, t.descripcion, t.notas_tecnico, t.tecnico_id, DATE_FORMAT(t.fecha_fin, '%Y-%m-%d') AS fecha_fin, t.garantia_meses, DATE_FORMAT(t.garantia_hasta, '%Y-%m-%d') AS garantia_hasta, t.garantia_meses,
            c.user_id, COALESCE(cf.nombre, u.nombre) AS cliente, p.nombre AS lugar, p.direccion, tt.nombre AS tipo_trabajo, st.nombre AS subtipo, h.nombre AS ambiente, e.nombre AS equipo
     FROM trabajos_cliente t JOIN clientes c ON c.id = t.cliente_id JOIN users u ON u.id = c.user_id JOIN propiedades p ON p.id = t.propiedad_id
     LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id LEFT JOIN tipos_trabajo tt ON tt.id = t.tipo_trabajo_id LEFT JOIN subtipos_trabajo st ON st.id = t.subtipo_trabajo_id
     LEFT JOIN habitaciones h ON h.id = t.habitacion_id LEFT JOIN entidades e ON e.id = t.entidad_id WHERE t.id = ?`, [Number(req.params.id) || 0])
  const mio = t && (esAdmin(req.user) || t.user_id === req.user.id || t.tecnico_id === req.user.id || (esStaff(req.user) && (await pool.query(`SELECT ${SQL_VOY('trabajo', '?')} AS va`, [t.id, req.user.id]))[0][0].va))
  const c = mio ? await leerFirmado(t.id) : null
  if (!c) return res.status(404).json({ error: 'Este trabajo no tiene conformidad firmada' })
  const { user_id, tecnico_id, ...trabajo } = t
  res.json({ ...c, trabajo })
}
// POST /api/trabajos/:id/conformidad — el cliente no estaba y firma después
export async function firmarConformidad(req, res) {
  const [[t]] = await pool.query(`SELECT t.id, t.estado, t.titulo, t.tecnico_id, c.user_id FROM trabajos_cliente t JOIN clientes c ON c.id = t.cliente_id WHERE t.id = ?`, [Number(req.params.id) || 0])
  const cliente = t?.user_id === req.user.id
  if (!t || !(esAdmin(req.user) || cliente || t.tecnico_id === req.user.id)) return res.status(404).json({ error: 'No encontrado' })
  if (t.estado !== 'completado') return res.status(400).json({ error: 'El trabajo todavía no está terminado' })
  const { datos, error } = leerConformidad(req.body, { exigir: false })
  if (error) return res.status(400).json({ error })
  if (!datos?.cliente_firma) return res.status(400).json({ error: 'Falta la firma' })
  if ((await leerFirmado(t.id, false))?.firmo_cliente) return res.status(409).json({ error: 'Este trabajo ya está firmado' })
  // Acá se completa solo la parte del cliente: la del técnico queda como estaba
  await firmarDespues(t.id, { ...datos, tecnico_firma: null, observaciones: null }, { id: cliente ? null : req.user.id, nombre: cliente ? null : req.user.nombre })
  if (cliente) await notificarAdmins('El cliente firmó', `${datos.cliente_nombre} firmó la conformidad de "${t.titulo}".`, 'trabajo', t.id).catch(() => {})
  res.json({ ok: true })
}

// POST /api/trabajos/:id/conformidad/pedir — recordárselo ahora
export async function pedirConformidad(req, res) {
  const [[t]] = await pool.query(`SELECT id, tecnico_id FROM trabajos_cliente WHERE id = ?`, [Number(req.params.id) || 0])
  if (!t || !(esAdmin(req.user) || t.tecnico_id === req.user.id)) return res.status(404).json({ error: 'No encontrado' })
  const f = await firmaPendiente(t.id)
  if (!f) return res.status(400).json({ error: 'Este trabajo no tiene una firma pendiente' })
  if (f.sin_app) return res.status(400).json({ error: 'Este cliente no usa la app. Hacelo firmar en tu teléfono.' })
  if (f.hace !== null && f.hace < 60) return res.status(400).json({ error: 'Ya se le avisó hace menos de una hora' })
  await pedirFirma(f)
  res.json({ ok: true })
}

// ── Subir la foto de portada (o adicionales) de un trabajo ──────────────────
// POST /api/trabajos/upload-foto — igual patrón que relevamientos: la imagen
// queda guardada de forma permanente en uploads/, servida por express.static.
export async function uploadFotoTrabajo(req, res) {
  if (!req.file) return res.status(400).json({ error: 'No se recibió ninguna imagen' })
  const url = `${API_URL}/${UPLOAD_DIR}/${req.file.filename}`
  res.json({ url })
}

// ── El cliente aprueba o rechaza el presupuesto de su trabajo ────────────────
// PATCH /api/trabajos/:id/responder-presupuesto  { aprobado: bool, motivo?: string }
export async function responderPresupuesto(req, res) {
  const { aprobado, motivo } = req.body
  if (typeof aprobado !== 'boolean') {
    return res.status(400).json({ error: 'aprobado (true/false) es requerido' })
  }

  const [[tc]] = await pool.execute(
    `SELECT tc.*, c.user_id as cliente_user_id
     FROM trabajos_cliente tc
     JOIN clientes c ON c.id = tc.cliente_id
     WHERE tc.id = ?`,
    [req.params.id]
  )
  if (!tc) return res.status(404).json({ error: 'No encontrado' })
  if (tc.cliente_user_id !== req.user.id && !esAdmin(req.user)) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  if (tc.estado !== 'presupuestado') {
    return res.status(400).json({ error: 'Este trabajo no tiene un presupuesto pendiente de respuesta' })
  }

  const nuevoEstado = aprobado ? 'aprobado' : 'cancelado'
  await pool.execute(
    `UPDATE trabajos_cliente SET estado = ?, respuesta_cliente = ? WHERE id = ?`,
    [nuevoEstado, esAdmin(req.user) ? `Lo cargó ${req.user.nombre}${motivo ? `: ${motivo}` : ''}` : (motivo || null), tc.id]
  )

  if (!esAdmin(req.user)) await notificarAdmins(
    aprobado ? 'Presupuesto aprobado' : 'Presupuesto rechazado',
    `El cliente ${aprobado ? 'aprobó' : 'rechazó'} el presupuesto de "${tc.titulo}".`,
    'trabajo', tc.id
  )

  res.json({ ok: true, estado: nuevoEstado })
}

// ── El cliente agenda día/horario para un trabajo ya aprobado ───────────────
// POST /api/trabajos/:id/agendar  { fecha: 'YYYY-MM-DD', franja: 'mañana'|'tarde' }
export async function agendarTrabajo(req, res) {
  const { fecha, franja, hora } = req.body
  if (!fecha || !['mañana', 'tarde'].includes(franja)) {
    return res.status(400).json({ error: 'fecha y franja (mañana|tarde) son requeridos' })
  }

  const [[tc]] = await pool.execute(
    `SELECT tc.*, c.user_id as cliente_user_id, p.zona_id, p.nombre AS lugar, p.direccion
     FROM trabajos_cliente tc
     JOIN clientes c ON c.id = tc.cliente_id
     JOIN propiedades p ON p.id = tc.propiedad_id
     WHERE tc.id = ?`,
    [req.params.id]
  )
  if (!tc) return res.status(404).json({ error: 'No encontrado' })
  if (tc.cliente_user_id !== req.user.id && !esAdmin(req.user)) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  if (tc.estado !== 'aprobado' && !(['reprogramar', 'agendado'].includes(tc.estado) && esAdmin(req.user))) {
    return res.status(400).json({ error: 'Este trabajo todavía no fue aprobado' })
  }
  // Administración puede elegir el técnico a mano (ahí la zona no importa)
  const soloId = esAdmin(req.user) && Number(req.body.tecnico_id) ? Number(req.body.tecnico_id) : null
  if (!tc.zona_id && !soloId) {
    return res.status(400).json({ error: 'La propiedad no tiene zona asignada, contactá a soporte' })
  }

  const noPuede = esAdmin(req.user) ? (esFecha(fecha) && fecha >= ahora().fecha ? null : 'Esa fecha ya pasó') : await fechaNoPermitida(fecha, req.user.id)
  if (noPuede) return res.status(400).json({ error: noPuede })

  // Ocupa al técnico todo lo que lleva el trabajo, no una hora fija
  const dur = Math.max(Math.round((Number(tc.horas_estimadas) || 1) * 60), 15)
  let ocupado = false
  // Ya tenía turno (se atrasó o cambia de técnico): se suelta el lugar viejo y, si
  // el nuevo no se puede, se deja todo como estaba
  const mueve = tc.estado === 'agendado'
  const [antes] = mueve ? await pool.query(`SELECT tecnico_id, fecha, desde, hasta, tipo, ref_id FROM agenda_bloques WHERE tipo = 'trabajo' AND ref_id = ?`, [tc.id]) : [[]]
  const [turnosViejos] = mueve ? await pool.query(`SELECT id FROM turnos_agendados WHERE trabajo_id = ? AND estado = 'agendado'`, [tc.id]) : [[]]
  if (mueve) await liberar('trabajo', tc.id)
  const op = { soloId, zonaId: tc.zona_id, propiedadId: tc.propiedad_id, fecha, franja, hora, dur, tipoTrabajoId: tc.tipo_trabajo_id, para: 'trabajo', tipo: 'trabajo' }
  const tecnico = await reservar(op, async (t) => {
    if (!t) return null
    // Dos toques seguidos en "Confirmar" no agendan dos veces
    const [u] = await pool.execute(`UPDATE trabajos_cliente SET estado = 'agendado', fecha_inicio = ?, tecnico_id = ?, motivo_reprogramacion = NULL, reprogramar_desde = NULL WHERE id = ? AND estado = ?`, [fecha, t.tecnico_id, tc.id, tc.estado])
    if (!u.affectedRows) { ocupado = true; return null }
    await pool.execute(
      `INSERT INTO turnos_agendados (trabajo_id, tecnico_id, fecha, franja, hora, duracion_min, horas_asignadas) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [tc.id, t.tecnico_id, fecha, franja, t.hora, dur, Math.min(dur / 60, 99.99)])
    return tc.id
  })
  if (mueve && !tecnico && antes.length) await pool.query(`INSERT INTO agenda_bloques (tecnico_id, fecha, desde, hasta, tipo, ref_id) VALUES ?`, [antes.map(b => Object.values(b))])
  if (mueve && tecnico) {
    if (turnosViejos.length) await pool.query(`UPDATE turnos_agendados SET estado = 'cancelado' WHERE id IN (?)`, [turnosViejos.map(t => t.id)])
    if (tc.tecnico_id && tc.tecnico_id !== tecnico.tecnico_id) await notificar(tc.tecnico_id, 'Ya no lo tenés asignado', `"${tc.titulo || 'El trabajo'}" en ${tc.lugar} pasó a otro técnico.`, 'trabajo', tc.id).catch(() => {})
  }
  if (ocupado) return res.status(409).json({ error: 'Este trabajo ya estaba agendado' })
  if (!tecnico && soloId) return res.status(409).json({ error: op.motivo ? `No se puede: ${op.motivo}` : 'Ese técnico no está libre en ese horario', motivo: op.motivo || null, ocupado: true })
  if (!tecnico) {
    const prox = await proximoTurno({ zonaId: tc.zona_id, propiedadId: tc.propiedad_id, dur, tipoTrabajoId: tc.tipo_trabajo_id, para: 'trabajo', esCliente: !esAdmin(req.user), antMin: await anticipacionDe(req.user.id) }, fecha, hora)
    return res.status(409).json({ error: `No hay técnicos libres en ese horario.${prox ? ` El próximo es el ${fechaTexto(prox.fecha)} a las ${prox.hora}.` : ' Elegí otro turno.'}`, proximo: prox })
  }

  await notificar(tc.cliente_user_id, 'Turno agendado', `Tu trabajo "${tc.titulo}" quedó agendado para el ${fechaTexto(fecha)} a las ${tecnico.hora}. Va ${tecnico.nombre}.`, 'trabajo', tc.id)
  await notificar(tecnico.tecnico_id, 'Nuevo trabajo agendado', `${tc.titulo}: ${fechaTexto(fecha)} a las ${tecnico.hora}, ${tc.lugar} (${tc.direccion}).`, 'trabajo', tc.id)
  await notificarAdmins('Trabajo agendado', `${tc.titulo}: ${fechaTexto(fecha)} a las ${tecnico.hora}. Va ${tecnico.nombre}.`, 'trabajo', tc.id)

  await acomodar('trabajo', tc.id)
  res.json({ ok: true, tecnico: tecnico.nombre, fecha, franja, hora: tecnico.hora, hasta: tecnico.segmentos.at(-1).fecha })
}

// ══════════════════════════════════════════════════════════════════════════
// REPROGRAMACIÓN — el técnico (o admin) libera el turno por clima o porque
// el cliente no puede, el admin gestiona y vuelve a habilitar el calendario
// para que el cliente elija una nueva fecha (mismo flujo que agendarTrabajo).
// ══════════════════════════════════════════════════════════════════════════

// POST /api/trabajos/:id/cambiar-turno { fecha, franja, hora } — el cliente mueve
// un turno que ya tenía, con la anticipación que pide la empresa
export async function cambiarTurnoTrabajo(req, res) {
  const a = await buscarAsignacion('trabajo', Number(req.params.id) || 0)
  if (!a || (a.user_id !== req.user.id && !esAdmin(req.user))) return res.status(404).json({ error: 'No encontrado' })
  if (a.estado !== 'agendado') return res.status(400).json({ error: 'Ese trabajo no tiene un turno para cambiar' })
  const r = await moverTurno(a, req)
  res.status(r.status || 200).json(r.error ? { error: r.error, proximo: r.proximo } : r)
}

// PATCH /api/trabajos/:id/reprogramar  { motivo: string }
// Lo puede pedir el técnico asignado o cualquier staff (admin/superadmin).
export async function solicitarReprogramacion(req, res) {
  const { motivo } = req.body
  if (!motivo?.trim()) {
    return res.status(400).json({ error: 'Contanos el motivo de la reprogramación' })
  }

  const [[tc]] = await pool.execute(
    `SELECT tc.*, c.user_id as cliente_user_id
     FROM trabajos_cliente tc
     JOIN clientes c ON c.id = tc.cliente_id
     WHERE tc.id = ?`,
    [req.params.id]
  )
  if (!tc) return res.status(404).json({ error: 'No encontrado' })

  const esStaffConPermiso = ['admin', 'superadmin'].includes(req.user.rol)
  const esTecnicoAsignado = req.user.rol === 'tecnico' && tc.tecnico_id === req.user.id
  if (!esStaffConPermiso && !esTecnicoAsignado) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  if (!['agendado', 'en_curso'].includes(tc.estado)) {
    return res.status(400).json({ error: 'Solo se puede reprogramar un trabajo agendado o en curso' })
  }

  // Se libera al técnico y el cliente elige otro día en el momento, sin esperar
  // a que alguien le habilite el calendario. Administración puede dárselo igual.
  await pedirOtroTurno(await buscarAsignacion('trabajo', tc.id), `Hay que cambiar el día (${motivo.trim().replace(/[.\s]+$/, '')}).`)
  await notificarAdmins('Trabajo para reprogramar', `"${tc.titulo}": ${motivo.trim()}. Ya le pedimos al cliente que elija otro día.`, 'trabajo', tc.id)
  if (tc.tecnico_id) {
    await notificar(tc.tecnico_id, 'Turno liberado', `Quedaste liberado del trabajo "${tc.titulo}".`, 'trabajo', tc.id)
  }

  res.json({ ok: true })
}

// PATCH /api/trabajos/:id/habilitar-reprogramacion — solo admin/superadmin.
// Vuelve el trabajo a 'aprobado', lo que reabre para el cliente la misma
// pantalla de "Agendar" que ya usa para elegir día y horario disponible.
export async function habilitarReprogramacion(req, res) {
  const [[tc]] = await pool.execute(
    `SELECT tc.*, c.user_id as cliente_user_id
     FROM trabajos_cliente tc
     JOIN clientes c ON c.id = tc.cliente_id
     WHERE tc.id = ?`,
    [req.params.id]
  )
  if (!tc) return res.status(404).json({ error: 'No encontrado' })
  if (tc.estado !== 'reprogramar') {
    return res.status(400).json({ error: 'Este trabajo no está esperando reprogramación' })
  }

  await pool.execute(`UPDATE trabajos_cliente SET estado = 'aprobado' WHERE id = ?`, [tc.id])

  await notificar(
    tc.cliente_user_id,
    'Ya podés elegir un nuevo turno',
    `Habilitamos el calendario para reprogramar "${tc.titulo}". Elegí el día y horario que mejor te quede.`,
    'trabajo', tc.id
  )

  res.json({ ok: true })
}

// ══════════════════════════════════════════════════════════════════════════
// CERTIFICADO DE GARANTÍA — los datos para que la app arme el PDF firmado y
// sellado. Solo trabajos completados con garantía. El código se genera una
// vez y queda fijo (sirve para verificarlo si el cliente lo presenta).
// GET /api/trabajos/:id/certificado
// ══════════════════════════════════════════════════════════════════════════
export async function getCertificado(req, res) {
  const [[tc]] = await pool.execute(
    `SELECT tc.*, c.user_id AS cliente_user_id, cu.nombre AS cliente_nombre, cu.email AS cliente_email,
            c.documento AS cliente_documento,
            p.nombre AS propiedad_nombre, p.direccion, p.tipo AS propiedad_tipo,
            l.nombre AS localidad,
            tt.nombre AS tipo_trabajo, st.nombre AS subtipo_trabajo,
            h.nombre AS habitacion_nombre, e.nombre AS entidad_nombre, e.datos_tecnicos,
            u.nombre AS tecnico_nombre
     FROM trabajos_cliente tc
     JOIN clientes c ON c.id = tc.cliente_id
     JOIN users cu ON cu.id = c.user_id
     JOIN propiedades p ON p.id = tc.propiedad_id
     LEFT JOIN localidades l ON l.id = p.localidad_id
     LEFT JOIN tipos_trabajo tt ON tt.id = tc.tipo_trabajo_id
     LEFT JOIN subtipos_trabajo st ON st.id = tc.subtipo_trabajo_id
     LEFT JOIN habitaciones h ON h.id = tc.habitacion_id
     LEFT JOIN entidades e ON e.id = tc.entidad_id
     LEFT JOIN users u ON u.id = tc.tecnico_id
     WHERE tc.id = ?`,
    [req.params.id]
  )
  if (!tc) return res.status(404).json({ error: 'No encontrado' })
  if (!esStaff(req.user) && tc.cliente_user_id !== req.user.id) {
    return res.status(403).json({ error: 'Sin permisos' })
  }
  if (tc.estado !== 'completado' || !(Number(tc.garantia_meses) > 0) || !tc.garantia_hasta) {
    return res.status(400).json({ error: 'Este trabajo no tiene garantía para certificar' })
  }

  let codigo = tc.certificado_codigo
  if (!codigo) {
    const anio = String(soloFecha(tc.fecha_fin) || hoyLocal()).slice(0, 4)
    codigo = `PSX-${anio}-${String(tc.id).padStart(5, '0')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`
    await pool.execute(
      `UPDATE trabajos_cliente SET certificado_codigo = ? WHERE id = ? AND certificado_codigo IS NULL`,
      [codigo, tc.id]
    )
    const [[again]] = await pool.execute(`SELECT certificado_codigo FROM trabajos_cliente WHERE id = ?`, [tc.id])
    codigo = again?.certificado_codigo || codigo
  }

  prepararTrabajo(tc)
  const firmaSello = await leerFirmaSello(), conforme = await leerFirmado(tc.id)

  res.json({
    codigo,
    emitido: hoyLocal(),
    trabajo: {
      id: tc.id, titulo: tc.titulo, descripcion: tc.descripcion,
      tipo_trabajo: tc.tipo_trabajo, subtipo_trabajo: tc.subtipo_trabajo,
      fecha_inicio: tc.fecha_inicio, fecha_fin: tc.fecha_fin,
      garantia_meses: tc.garantia_meses, garantia_hasta: tc.garantia_hasta,
      garantia_estado: tc.garantia_estado, dias_restantes: tc.dias_restantes,
      tecnico_nombre: tc.tecnico_nombre,
    },
    cliente: { nombre: tc.cliente_nombre, documento: tc.cliente_documento || null },
    lugar: {
      nombre: tc.propiedad_nombre, direccion: tc.direccion, tipo: tc.propiedad_tipo,
      localidad: tc.localidad, habitacion: tc.habitacion_nombre, equipo: tc.entidad_nombre,
    },
    firma: firmaSello.firma ? { imagen: firmaSello.firma.imagen, aclaracion: firmaSello.firma.aclaracion, cargo: firmaSello.firma.cargo } : null,
    sello: firmaSello.sello ? { imagen: firmaSello.sello.imagen } : null,
    conforme: conforme?.firmo_cliente ? { imagen: conforme.cliente_firma, nombre: conforme.cliente_nombre, documento: conforme.cliente_documento, fecha: conforme.firmado_el } : null,
  })
}
