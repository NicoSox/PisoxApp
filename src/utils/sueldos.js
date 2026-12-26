// src/utils/sueldos.js
// ─────────────────────────────────────────────────────────────────────────────
// Cómo cobra cada uno (dic 2026). Lo define solo el superadmin, por persona:
//   · reparto: su parte de cada trabajo (es lo que vale si no se eligió nada)
//   · sueldo:  un monto fijo por mes, quincena o semana, con o sin su parte
// Cada cambio rige desde una fecha y no toca lo anterior. Un aumento a mitad de
// mes se calcula por días. Es un registro interno: no es un recibo de sueldo.
// ─────────────────────────────────────────────────────────────────────────────
import pool from './db.js'
import { ahora, sumarDias } from './agenda.js'
import { pesos } from './cobros.js'
import { notificar } from '../services/pushService.js'

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100
export const CADA = ['mes', 'quincena', 'semana']
const MES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']
const dias = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1
const finDeMes = (f) => { const [y, m] = f.split('-').map(Number); return `${f.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}` }
const corta = (f) => `${Number(f.slice(8))}/${Number(f.slice(5, 7))}`

/** El período completo en el que cae esa fecha */
export function periodoDe(cada, f) {
  if (cada === 'semana') { const d = new Date(`${f}T00:00:00Z`).getUTCDay(), desde = sumarDias(f, -((d + 6) % 7)), hasta = sumarDias(desde, 6); return { clave: `s${desde}`, desde, hasta, nombre: `la semana del ${corta(desde)} al ${corta(hasta)}` } }
  const mes = `${MES[Number(f.slice(5, 7)) - 1]} de ${f.slice(0, 4)}`
  if (cada === 'mes') return { clave: `m${f.slice(0, 7)}-01`, desde: `${f.slice(0, 7)}-01`, hasta: finDeMes(f), nombre: mes }
  const una = Number(f.slice(8)) <= 15
  return { clave: `q${f.slice(0, 7)}-${una ? '01' : '16'}`, desde: `${f.slice(0, 7)}-${una ? '01' : '16'}`, hasta: una ? `${f.slice(0, 7)}-15` : finDeMes(f), nombre: `la ${una ? 'primera' : 'segunda'} quincena de ${mes}` }
}

/** Los cambios de forma de cobro de cada uno, del más viejo al más nuevo: Map id → [] */
export async function formasDe(ids = null) {
  const m = new Map()
  if (ids && !ids.length) return m
  const [l] = await pool.query(`SELECT id, user_id, DATE_FORMAT(desde, '%Y-%m-%d') AS desde, forma, monto, cada, con_parte, nota FROM formas_cobro${ids ? ' WHERE user_id IN (?)' : ''} ORDER BY user_id, desde`, ids ? [ids] : [])
  for (const x of l) { if (!m.has(x.user_id)) m.set(x.user_id, []); m.get(x.user_id).push({ ...x, monto: x.monto == null ? null : r2(x.monto), con_parte: !!x.con_parte }) }
  return m
}
/** La que rige ese día (null = reparto) */
export const formaEl = (l, fecha) => (l || []).filter(x => x.desde <= fecha).at(-1) || null
/** ¿Ese día cobraba sueldo y nada más? Entonces no entra en el reparto */
export const soloSueldo = (l, fecha) => { const f = formaEl(l, fecha); return f?.forma === 'sueldo' && !f.con_parte }

/** Los períodos que le corresponden hasta ese día, con lo que vale cada uno */
export function periodos(l, hasta) {
  const m = new Map()
  ;(l || []).forEach((x, i) => {
    if (x.forma !== 'sueldo') return
    const fin = l[i + 1] ? sumarDias(l[i + 1].desde, -1) : null
    for (let f = x.desde, n = 0; f <= hasta && (!fin || f <= fin) && n < 400; n++) {
      const p = periodoDe(x.cada, f), a = x.desde > p.desde ? x.desde : p.desde, b = fin && fin < p.hasta ? fin : p.hasta
      const q = m.get(p.clave) || { ...p, monto: 0, dias: 0 }
      q.monto += x.monto * dias(a, b) / dias(p.desde, p.hasta); q.dias += dias(a, b); q.cierra = b
      m.set(p.clave, q)
      f = sumarDias(p.hasta, 1)
    }
  })
  return [...m.values()].map(p => ({ ...p, monto: r2(p.monto), parcial: p.dias < dias(p.desde, p.hasta) }))
}

/** Sueldos con sus ajustes y lo ya pagado. Sin userId, los de todos */
export async function sueldos(userId = null, reloj = ahora().fecha) {
  const f = await formasDe(userId ? [userId] : null), ids = [...f.keys()]
  if (!ids.length) return []
  const [[us], [aj], [pg]] = await Promise.all([
    pool.query(`SELECT id, nombre FROM users WHERE id IN (?)`, [ids]),
    pool.query(`SELECT user_id, periodo, monto, nota FROM sueldos_ajustes WHERE user_id IN (?)`, [ids]),
    pool.query(`SELECT user_id, periodo, SUM(monto) AS total, DATE_FORMAT(MAX(fecha), '%Y-%m-%d') AS ultimo FROM pagos_equipo WHERE user_id IN (?) AND concepto = 'sueldo' AND anulado_el IS NULL GROUP BY user_id, periodo`, [ids]),
  ])
  const res = []
  for (const u of us) for (const p of periodos(f.get(u.id), reloj)) {
    const a = aj.find(x => x.user_id === u.id && x.periodo === p.clave), y = pg.find(x => x.user_id === u.id && x.periodo === p.clave)
    const monto = a ? r2(a.monto) : p.monto, pagado = r2(y?.total), falta = Math.max(r2(monto - pagado), 0), listo = p.cierra <= reloj
    res.push({ user_id: u.id, nombre: u.nombre, periodo: p.clave, titulo: `Sueldo de ${p.nombre}`, desde: p.desde, hasta: p.cierra, calculado: p.monto, parcial: p.parcial, ajustado: !!a, nota: a?.nota || null, monto, pagado, falta, listo, pagado_el: y?.ultimo || null, estado: !falta ? (monto ? 'pagado' : 'sin_monto') : listo ? 'a_pagar' : 'en_curso' })
  }
  return res.sort((a, b) => a.hasta.localeCompare(b.hasta) || a.nombre.localeCompare(b.nombre))
}

/** Cerró una quincena, un mes o una semana: se le recuerda al superadmin */
export async function avisarSueldos(reloj = ahora()) {
  const { fecha, min } = reloj
  if (min < 540 || min > 1200) return 0
  const l = (await sueldos(null, fecha)).filter(x => x.estado === 'a_pagar' && x.hasta < fecha && x.hasta >= sumarDias(fecha, -3)), dia = l.at(-1)?.hasta
  if (!dia) return 0
  const [sa] = await pool.query(`SELECT id FROM users WHERE activo = 1 AND rol = 'superadmin'`), total = l.reduce((a, x) => a + x.falta, 0)
  let n = 0
  for (const s of sa) {
    const [r] = await pool.query(`INSERT IGNORE INTO avisos_diarios (user_id, fecha, clase) VALUES (?, ?, 'sueldos')`, [s.id, dia])
    if (!r.affectedRows) continue
    await notificar(s.id, 'Toca pagar sueldos', `${l.length === 1 ? `${l[0].nombre}, ${l[0].titulo.toLowerCase()}` : `Son ${l.length}`}: ${pesos(total)}.`, 'pagos-equipo', null).catch(() => {}); n++
  }
  return n
}

/** Se desactivó la cuenta: el sueldo deja de correr desde mañana */
export async function cortarSueldo(userId, quien) {
  const l = (await formasDe([userId])).get(userId), hoy = ahora().fecha
  if (!l?.some(x => x.desde > hoy) && formaEl(l, hoy)?.forma !== 'sueldo') return
  await pool.query(`DELETE FROM formas_cobro WHERE user_id = ? AND desde > ?`, [userId, hoy])
  await pool.query(`INSERT INTO formas_cobro (user_id, desde, forma, nota, creado_por) VALUES (?, ?, 'reparto', 'Se desactivó la cuenta', ?)`, [userId, sumarDias(hoy, 1), quien || null])
}
