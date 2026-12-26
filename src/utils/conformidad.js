// src/utils/conformidad.js
// Al terminar un trabajo firman el técnico y el cliente, en el momento y en el
// teléfono del técnico. Una vez firmado no se toca.
import pool from './db.js'
import { ahora, sumarDias } from './agenda.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

const texto = (v, n) => String(v ?? '').trim().slice(0, n) || null
// Solo trazos dibujados en la app: nada más puede venir adentro de ese SVG
export function trazoValido(v) {
  if (typeof v !== 'string' || v.length > 60000 || !v.startsWith('data:image/svg+xml')) return false
  let svg; try { svg = decodeURIComponent(v.slice(v.indexOf(',') + 1)) } catch { return false }
  return /^<svg [^<>]*>(<path d="[ML0-9.,\s-]+" [^<>]*\/>)+<\/svg>$/.test(svg) && !/\son\w+\s*=|href|url\(/i.test(svg)
}

/** Revisa lo que mandó la app. { error } o { datos } */
export function leerConformidad(c, { exigir }) {
  if (!c) return exigir ? { error: 'Falta la firma. Actualizá la app para poder terminar el trabajo.', viejo: true } : { datos: null }
  const motivo = texto(c.sin_firma_motivo, 200), nombre = texto(c.cliente_nombre, 120)
  if (c.tecnico_firma && !trazoValido(c.tecnico_firma)) return { error: 'La firma del técnico no es válida' }
  if (c.cliente_firma && !trazoValido(c.cliente_firma)) return { error: 'La firma del cliente no es válida' }
  if (exigir && !c.tecnico_firma) return { error: 'Falta tu firma' }
  if (!c.cliente_firma && !motivo && exigir) return { error: 'Falta la firma del cliente, o por qué no firmó' }
  if (c.cliente_firma && !nombre) return { error: 'Falta el nombre de quien firma' }
  return { datos: { tecnico_firma: c.tecnico_firma || null, cliente_firma: c.cliente_firma || null, cliente_nombre: c.cliente_firma ? nombre : null, cliente_documento: c.cliente_firma ? texto(c.cliente_documento, 30) : null, observaciones: texto(c.observaciones, 500), sin_firma_motivo: c.cliente_firma ? null : motivo } }
}

export async function guardarConformidad(trabajoId, d, user) {
  if (!d || (!d.tecnico_firma && !d.cliente_firma && !d.sin_firma_motivo && !d.observaciones)) return
  await pool.query(
    `INSERT IGNORE INTO conformidades (trabajo_id, tecnico_id, tecnico_nombre, tecnico_firma, cliente_nombre, cliente_documento, cliente_firma, observaciones, sin_firma_motivo, firmado_el)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [trabajoId, user.id, user.nombre, d.tecnico_firma, d.cliente_nombre, d.cliente_documento, d.cliente_firma, d.observaciones, d.sin_firma_motivo])
}
/** El cliente no estaba y firma después: se completa solo lo que faltaba */
export async function firmarDespues(trabajoId, d, user) {
  await guardarConformidad(trabajoId, d, user)
  await pool.query(
    `UPDATE conformidades SET cliente_nombre = ?, cliente_documento = ?, cliente_firma = ?, sin_firma_motivo = NULL, firmado_el = UTC_TIMESTAMP() WHERE trabajo_id = ? AND cliente_firma IS NULL`,
    [d.cliente_nombre, d.cliente_documento, d.cliente_firma, trabajoId])
}
export async function leerFirmado(trabajoId, conImagenes = true) {
  const [[c]] = await pool.query(
    `SELECT tecnico_nombre, cliente_nombre, cliente_documento, observaciones, sin_firma_motivo, firma_avisos, DATE_FORMAT(DATE_SUB(firma_avisada, INTERVAL 3 HOUR), '%Y-%m-%d %H:%i') AS firma_avisada, cliente_firma IS NOT NULL AS firmo_cliente, tecnico_firma IS NOT NULL AS firmo_tecnico,
            DATE_FORMAT(DATE_SUB(firmado_el, INTERVAL 3 HOUR), '%Y-%m-%d %H:%i') AS firmado_el${conImagenes ? ', tecnico_firma, cliente_firma' : ''} FROM conformidades WHERE trabajo_id = ?`, [trabajoId])
  return c ? { ...c, firmo_cliente: !!c.firmo_cliente, firmo_tecnico: !!c.firmo_tecnico } : null
}

// ── Pedirle la firma al cliente ─────────────────────────────────────────────
// Al que no estaba se le recuerda dos veces por día (a la mañana y a la tarde)
// los primeros tres días y después una, hasta quince días. Si dijo que no quería
// firmar no se le insiste: eso lo habla administración.
const NO_QUISO = `(k.sin_firma_motivo LIKE '%no quiso%' OR k.sin_firma_motivo LIKE '%declined%')`
const SQL_FALTA = `
  SELECT t.id, t.titulo, c.user_id, u.nombre AS cliente, p.nombre AS lugar, u.email LIKE '%@sin-cuenta.pisox' AS sin_app, k.firma_avisos, ${NO_QUISO} AS no_quiso,
         TIMESTAMPDIFF(MINUTE, k.firma_avisada, UTC_TIMESTAMP()) AS hace, DATE_FORMAT(DATE_SUB(k.firmado_el, INTERVAL 3 HOUR), '%Y-%m-%d') AS desde
  FROM conformidades k JOIN trabajos_cliente t ON t.id = k.trabajo_id JOIN clientes c ON c.id = t.cliente_id JOIN users u ON u.id = c.user_id JOIN propiedades p ON p.id = t.propiedad_id
  WHERE k.cliente_firma IS NULL AND t.estado = 'completado'`

/** Los trabajos que un cliente tiene para firmar (se los muestra la app al abrir) */
export async function porFirmar(userId) {
  const [l] = await pool.query(`${SQL_FALTA} AND c.user_id = ? AND NOT COALESCE(${NO_QUISO}, 0) ORDER BY k.firmado_el DESC LIMIT 10`, [userId])
  return l.map(({ id, titulo, lugar, desde }) => ({ id, titulo, lugar, desde }))
}
export async function pedirFirma(t) {
  // Se anota antes de avisar: si hay dos procesos, avisa uno solo
  const [r] = await pool.query(`UPDATE conformidades SET firma_avisada = UTC_TIMESTAMP(), firma_avisos = firma_avisos + 1 WHERE trabajo_id = ? AND cliente_firma IS NULL AND firma_avisos = ?`, [t.id, t.firma_avisos])
  if (!r.affectedRows) return false
  await notificar(t.user_id, 'Falta tu firma', `Terminamos "${t.titulo}" en ${t.lugar}. Mirá cómo quedó y, si está todo bien, firmá desde la app. Es un minuto.`, 'trabajo', t.id)
  return true
}
/** null: se puede avisar · si no, por qué no */
export async function firmaPendiente(trabajoId) { const [[t]] = await pool.query(`${SQL_FALTA} AND t.id = ?`, [trabajoId]); return t || null }

export async function vigilarFirmas(reloj = ahora()) {
  const { fecha, min } = reloj, manana = min >= 600 && min < 720, tarde = min >= 1080 && min < 1200
  if (!manana && !tarde) return 0
  const [l] = await pool.query(`${SQL_FALTA} AND NOT COALESCE(${NO_QUISO}, 0) AND (k.firma_avisada IS NULL OR k.firma_avisada < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 HOUR)) LIMIT 200`)
  let n = 0
  for (const t of l) {
    if (t.sin_app || t.desde < sumarDias(fecha, -15) || (tarde && t.desde < sumarDias(fecha, -3))) continue
    if (await pedirFirma(t).catch(e => { console.error('[firma]', e.message) })) n++
    // A los diez días se le cuenta a administración, una sola vez
    if (t.desde === sumarDias(fecha, -10) && manana) await notificarAdmins('Sigue sin firmar', `${t.cliente} no firmó la conformidad de "${t.titulo}" y ya le avisamos ${t.firma_avisos + 1} veces. Conviene llamarlo.`, 'trabajo', t.id).catch(() => {})
  }
  return n
}
