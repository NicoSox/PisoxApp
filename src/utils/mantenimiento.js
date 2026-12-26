// src/utils/mantenimiento.js
// Mantenimiento periódico: cada cuánto conviene repetir un trabajo (limpiar un
// aire, pintar una reja). Al terminarlo se anota cuándo vuelve a tocar y ese
// día se le avisa al cliente, que elige el turno en su app.
import pool from './db.js'
import { ahora, sumarDias } from './agenda.js'
import { sumarMeses } from './garantia.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

const claveDe = (t) => `p${t.propiedad_id}-h${t.habitacion_id || 0}-e${t.entidad_id || 0}-t${t.tipo_trabajo_id || 0}-s${t.subtipo_trabajo_id || 0}`

export const SQL_MANT = `
  SELECT m.id, m.trabajo_id, m.propiedad_id, m.habitacion_id, m.entidad_id, m.tipo_trabajo_id, m.subtipo_trabajo_id, m.cada_meses, m.estado, m.visita_id, m.turno_trabajo_id, m.avisos,
         DATE_FORMAT(m.proximo, '%Y-%m-%d') AS proximo, DATE_FORMAT(m.ultimo, '%Y-%m-%d') AS ultimo, DATE_FORMAT(m.avisado_el, '%Y-%m-%d') AS avisado_el,
         t.titulo, tt.nombre AS tipo_trabajo, tt.icono, st.nombre AS subtipo, h.nombre AS ambiente, e.nombre AS equipo,
         p.nombre AS lugar, p.direccion, p.cliente_id, u.id AS user_id, u.nombre AS cliente, COALESCE(cf.nombre, u.nombre) AS para, COALESCE(cf.telefono, c.telefono) AS telefono, u.email LIKE '%@sin-cuenta.pisox' AS sin_app
  FROM mantenimientos m JOIN propiedades p ON p.id = m.propiedad_id JOIN clientes c ON c.id = p.cliente_id JOIN users u ON u.id = c.user_id
  LEFT JOIN trabajos_cliente t ON t.id = m.trabajo_id LEFT JOIN tipos_trabajo tt ON tt.id = m.tipo_trabajo_id LEFT JOIN subtipos_trabajo st ON st.id = m.subtipo_trabajo_id
  LEFT JOIN habitaciones h ON h.id = m.habitacion_id LEFT JOIN entidades e ON e.id = m.entidad_id LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id`

export const queEs = (m) => [m.subtipo && m.tipo_trabajo ? `${m.tipo_trabajo}: ${m.subtipo}` : m.tipo_trabajo || m.titulo || 'Mantenimiento', m.equipo || m.ambiente].filter(Boolean).join(' · ')

/** Se terminó un trabajo: anota (o corre) la próxima fecha. meses: a mano, si no los del subtipo */
export async function programar(trabajoId, meses = null, { avisar = true } = {}) {
  const [[t]] = await pool.query(
    `SELECT t.id, t.visita_id, t.propiedad_id, t.habitacion_id, t.entidad_id, t.tipo_trabajo_id, t.subtipo_trabajo_id, DATE_FORMAT(t.fecha_fin, '%Y-%m-%d') AS fin, st.mantenimiento_meses AS sugerido
     FROM trabajos_cliente t LEFT JOIN subtipos_trabajo st ON st.id = t.subtipo_trabajo_id WHERE t.id = ? AND t.estado = 'completado'`, [trabajoId])
  if (!t?.fin) return null
  const clave = claveDe(t)
  // Salió de un aviso: es el mismo mantenimiento aunque ahora tenga más detalle
  const deAviso = `estado = 'agendado' AND (turno_trabajo_id = ? OR (visita_id IS NOT NULL AND visita_id = ?))`, suyo = [t.id, t.visita_id]
  await pool.query(`UPDATE IGNORE mantenimientos SET clave = ? WHERE ${deAviso}`, [clave, ...suyo])
  const [[antes]] = await pool.query(`SELECT id, cada_meses, estado FROM mantenimientos WHERE clave = ?`, [clave])
  // Si ya se repetía cada X (puesto a mano) o el cliente dijo que no, se respeta
  if (antes?.estado === 'parado' && !meses) return null
  const cada = Number(meses) || antes?.cada_meses || Number(t.sugerido) || 0
  if (!(cada >= 1 && cada <= 60)) return null
  const proximo = sumarMeses(t.fin, cada)
  await pool.query(
    `INSERT INTO mantenimientos (clave, trabajo_id, propiedad_id, habitacion_id, entidad_id, tipo_trabajo_id, subtipo_trabajo_id, cada_meses, ultimo, proximo, avisar_solo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE trabajo_id = VALUES(trabajo_id), cada_meses = VALUES(cada_meses), ultimo = VALUES(ultimo), proximo = VALUES(proximo), estado = 'activo', visita_id = NULL, turno_trabajo_id = NULL, avisado_el = NULL, avisos = 0, avisar_solo = VALUES(avisar_solo)`,
    [clave, t.id, t.propiedad_id, t.habitacion_id, t.entidad_id, t.tipo_trabajo_id, t.subtipo_trabajo_id, cada, t.fin, proximo, avisar ? 1 : 0])
  await pool.query(`DELETE FROM mantenimientos WHERE ${deAviso} AND clave <> ?`, [...suyo, clave])
  return proximo
}

/**
 * Se puso (o cambió) cada cuánto se repite un subtipo: se anotan los trabajos ya
 * hechos. A los que se les pasó la fecha NO se les escribe solo: los ve
 * administración y decide a quién avisar.
 */
export async function programarViejos(subtipoId) {
  const hoy = ahora().fecha
  const [l] = await pool.query(
    `SELECT t.id, DATE_FORMAT(t.fecha_fin, '%Y-%m-%d') AS fin, st.mantenimiento_meses AS cada FROM trabajos_cliente t JOIN subtipos_trabajo st ON st.id = t.subtipo_trabajo_id
     WHERE t.subtipo_trabajo_id = ? AND t.estado = 'completado' AND t.fecha_fin >= DATE_SUB(?, INTERVAL 24 MONTH) AND st.mantenimiento_meses > 0
       AND NOT EXISTS (SELECT 1 FROM mantenimientos m WHERE m.trabajo_id = t.id) ORDER BY t.fecha_fin`, [subtipoId, hoy])
  let n = 0
  for (const t of l) if (await programar(t.id, null, { avisar: sumarMeses(t.fin, t.cada) > hoy })) n++
  return n
}

export async function avisar(m, quien = null) {
  const que = queEs(m)
  if (m.sin_app) { if (!quien) await notificarAdmins('Toca mantenimiento', `${m.para}: ${que}. No usa la app, avisale por WhatsApp.`, 'mantenimiento', m.id) }
  else await notificar(m.user_id, 'Ya toca el mantenimiento', `${que} en ${m.lugar}. La última vez fue el ${m.ultimo.split('-').reverse().join('/')}. Elegí el día que te quede bien.`, 'mantenimiento', m.id)
  await pool.query(`UPDATE mantenimientos SET avisado_el = ?, avisos = avisos + 1, avisar_solo = 1 WHERE id = ?`, [ahora().fecha, m.id])
}

/** Todos los días, de 10 a 13: avisa hasta tres veces, cada quince días */
export async function vigilarMantenimientos(reloj = ahora()) {
  const { fecha, min } = reloj
  // La visita que se había sacado se canceló: vuelve a tocar
  await pool.query(`UPDATE mantenimientos m LEFT JOIN visitas_tecnicas v ON v.id = m.visita_id AND v.estado <> 'cancelada' LEFT JOIN trabajos_cliente t ON t.id = m.turno_trabajo_id AND t.estado <> 'cancelado'
    SET m.estado = 'activo', m.visita_id = NULL, m.turno_trabajo_id = NULL WHERE m.estado = 'agendado' AND v.id IS NULL AND t.id IS NULL`)
  // Se hizo pero nadie cargó el trabajo: se cuenta desde esa visita
  const [hechas] = await pool.query(
    `SELECT m.id, m.cada_meses, DATE_FORMAT(COALESCE(v.fecha_realizada, v.fecha_confirmada, v.fecha_solicitada), '%Y-%m-%d') AS dia FROM mantenimientos m JOIN visitas_tecnicas v ON v.id = m.visita_id
     WHERE m.estado = 'agendado' AND v.estado = 'realizada' AND COALESCE(v.fecha_realizada, v.fecha_confirmada, v.fecha_solicitada) < DATE_SUB(?, INTERVAL 45 DAY)`, [fecha])
  for (const h of hechas) await pool.query(`UPDATE mantenimientos SET estado = 'activo', visita_id = NULL, ultimo = ?, proximo = ?, avisos = 0, avisado_el = NULL WHERE id = ?`, [h.dia, sumarMeses(h.dia, h.cada_meses), h.id])
  if (min < 600 || min > 780) return 0
  const [l] = await pool.query(`${SQL_MANT} WHERE m.estado = 'activo' AND m.avisar_solo = 1 AND m.proximo <= ? AND m.avisos < 3 AND (m.avisado_el IS NULL OR m.avisado_el <= ?) AND p.activo = 1 LIMIT 100`, [fecha, sumarDias(fecha, -15)])
  let n = 0
  for (const m of l) {
    // Se marca antes de avisar: si hay dos procesos, avisa uno solo
    const [r] = await pool.query(`UPDATE mantenimientos SET avisado_el = ? WHERE id = ? AND NOT (avisado_el <=> ?)`, [fecha, m.id, fecha])
    if (!r.affectedRows) continue
    await avisar(m).catch(e => console.error('[mantenimiento]', e.message)); n++
  }
  return n
}
