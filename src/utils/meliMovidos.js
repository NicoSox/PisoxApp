// src/utils/meliMovidos.js
// Los días fijos de Mercado Libre se pueden correr una sola vez (un feriado, un
// cambio que pidió Meli) sin tocar la rotación: el resto de las semanas sigue igual.
// Cada fila dice "a este técnico, el día fijo tal, esta vez le toca tal otro".
import pool from './db.js'
import { ahora, sumarDias, configAgenda, cargarMeli, diaMeli, choquesConMeli } from './agenda.js'
import { notificar } from '../services/pushService.js'

const mal = (texto, status = 400) => Object.assign(new Error(texto), { status })
const D = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
export const diaTxt = (f) => { const [y, m, d] = f.split('-').map(Number); return `${D[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d}/${m}` }

/** Pasa el día de esos técnicos a otra fecha (nueva: null = esa vez no van) */
export async function moverDia({ fecha, nueva, tecnicos, motivo, user }) {
  const hoy = ahora().fecha
  if (nueva && nueva === fecha) throw mal('Elegí un día distinto')
  if (nueva && (nueva < sumarDias(fecha, -60) || nueva > sumarDias(fecha, 60))) throw mal('Elegí un día más cercano (hasta 60 días)')
  const [us] = await pool.query(`SELECT id, nombre FROM users WHERE id IN (?)`, [tecnicos])
  const o = await cargarMeli(tecnicos), nombre = (id) => us.find(u => u.id === id)?.nombre || 'Ese técnico'
  // Primero se revisa todo: o se mueven todos, o ninguno
  for (const id of tecnicos) {
    if (!diaMeli(o, id, fecha)) throw mal(`${nombre(id)} no va a Mercado Libre el ${diaTxt(fecha)}`)
    if (nueva && diaMeli(o, id, nueva)) throw mal(`${nombre(id)} ya va a Mercado Libre el ${diaTxt(nueva)}`)
  }
  const [vino] = await pool.query(`SELECT user_id FROM asistencias WHERE presente = 1 AND fecha = ? AND user_id IN (?) LIMIT 1`, [fecha, tecnicos])
  if (vino.length) throw mal(`${nombre(vino[0].user_id)} está marcado presente el ${diaTxt(fecha)}. Sacale el presente y después mové el día.`)
  if (nueva) {
    const [lic] = await pool.query(`SELECT user_id FROM solicitudes_ausencia WHERE estado = 'aprobada' AND user_id IN (?) AND ? BETWEEN fecha_desde AND fecha_hasta LIMIT 1`, [tecnicos, nueva])
    if (lic.length) throw mal(`${nombre(lic[0].user_id)} está de licencia el ${diaTxt(nueva)}`)
  }

  const con = await pool.getConnection()
  try {
    await con.beginTransaction()
    for (const id of tecnicos) {
      const d = diaMeli(o, id, fecha)
      if (d.extra) {
        // Un día extra no se repite: se cambia directamente
        if (nueva && !d.fijo) await con.query(`UPDATE schedule_mercadolibre SET fecha = ? WHERE tecnico_id = ? AND es_bucle = 0 AND fecha = ?`, [nueva, id, fecha])
        else await con.query(`DELETE FROM schedule_mercadolibre WHERE tecnico_id = ? AND es_bucle = 0 AND fecha = ?`, [id, fecha])
      }
      if (!d.fijo) continue
      if (nueva === d.fijo) await con.query(`DELETE FROM meli_movidos WHERE tecnico_id = ? AND fecha = ?`, [id, d.fijo])      // volvió a su día
      else await con.query(
        `INSERT INTO meli_movidos (tecnico_id, fecha, nueva_fecha, motivo, creado_por) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE nueva_fecha = VALUES(nueva_fecha), motivo = VALUES(motivo), creado_por = VALUES(creado_por)`, [id, d.fijo, nueva, motivo, user.id])
    }
    await con.commit()
  } catch (e) { await con.rollback(); throw e } finally { con.release() }

  const choques = []
  for (const id of tecnicos) {
    if (nueva) choques.push(...(await choquesConMeli(id, f => f === nueva)).map(c => ({ ...c, tecnico: nombre(id) })))
    if (fecha >= hoy || (nueva && nueva >= hoy)) {
      const por = motivo ? ` (${motivo})` : ''
      await notificar(id, 'Cambió tu día de Mercado Libre', nueva ? `El ${diaTxt(fecha)} pasó al ${diaTxt(nueva)}${por}.` : `El ${diaTxt(fecha)} no tenés que ir${por}.`, 'meli', null).catch(() => {})
    }
  }
  return { ok: true, movidos: tecnicos.length, choques }
}

/** Deshace: vuelve a su día fijo */
export async function volverDia({ fecha, tecnico }) {
  const [[m]] = await pool.query(`SELECT DATE_FORMAT(nueva_fecha, '%Y-%m-%d') AS nueva FROM meli_movidos WHERE tecnico_id = ? AND fecha = ?`, [tecnico, fecha])
  if (!m) throw mal('Ese día no estaba movido', 404)
  // Si ya estaba marcado presente el otro día, eso no se borra: queda como que fue fuera de la rotación
  await pool.query(`DELETE FROM meli_movidos WHERE tecnico_id = ? AND fecha = ?`, [tecnico, fecha])
  const hoy = ahora().fecha
  if (fecha >= hoy || (m.nueva && m.nueva >= hoy)) await notificar(tecnico, 'Cambió tu día de Mercado Libre', m.nueva ? `Al final vas el ${diaTxt(fecha)}, no el ${diaTxt(m.nueva)}.` : `Al final el ${diaTxt(fecha)} sí tenés que ir.`, 'meli', null).catch(() => {})
  return { ok: true, movidos: 1, choques: await choquesConMeli(tecnico, f => f === fecha) }
}

export async function listarMovidos(desde, hasta, tecnicoId = null) {
  const [l] = await pool.query(
    `SELECT m.tecnico_id, u.nombre AS tecnico, DATE_FORMAT(m.fecha, '%Y-%m-%d') AS fecha, DATE_FORMAT(m.nueva_fecha, '%Y-%m-%d') AS nueva, m.motivo
     FROM meli_movidos m JOIN users u ON u.id = m.tecnico_id
     WHERE (m.fecha BETWEEN ? AND ? OR m.nueva_fecha BETWEEN ? AND ?)${tecnicoId ? ' AND m.tecnico_id = ?' : ''} ORDER BY m.fecha`, [desde, hasta, desde, hasta, ...(tecnicoId ? [tecnicoId] : [])])
  // Si después se cambió la rotación y ese ya no es su día, el cambio no corre
  const o = await cargarMeli([...new Set(l.map(x => x.tecnico_id))])
  return l.filter(x => o.esFijo(x.tecnico_id, x.fecha))
}

/** Se viene un feriado y hay gente en Mercado Libre: se le avisa a administración con tiempo */
export async function avisarFeriadosMeli(reloj = ahora()) {
  const { fecha, min } = reloj
  if (min < 540 || min > 780) return 0
  const cfg = await configAgenda(), hasta = sumarDias(fecha, 5), prox = [...cfg.feriados].filter(([f]) => f > fecha && f <= hasta).sort()
  if (!prox.length) return 0
  const [ts] = await pool.query(`SELECT id, nombre FROM users WHERE activo = 1 AND rol = 'tecnico'`), [ad] = await pool.query(`SELECT id FROM users WHERE activo = 1 AND rol IN ('admin', 'superadmin')`)
  const o = await cargarMeli(ts.map(t => t.id))
  let n = 0
  for (const [f, nombre] of prox) {
    const van = ts.filter(t => diaMeli(o, t.id, f)).map(t => t.nombre)
    if (!van.length) continue
    for (const a of ad) {
      const [r] = await pool.query(`INSERT IGNORE INTO avisos_diarios (user_id, fecha, clase) VALUES (?, ?, 'feriado-meli')`, [a.id, f])
      if (!r.affectedRows) continue
      await notificar(a.id, 'Feriado con gente en Mercado Libre', `El ${diaTxt(f)} es feriado (${nombre}) y le${van.length > 1 ? 's' : ''} toca ir a ${van.join(', ')}. Si se trabaja otro día, movelo desde el calendario.`, 'meli', null).catch(() => {}); n++
    }
  }
  return n
}
