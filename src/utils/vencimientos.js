// src/utils/vencimientos.js
// Qué quedó atrasado, qué toca hoy y qué vence pronto. De acá salen el bloque
// de Inicio, el resumen de cada mañana y el aviso de la noche. Gratis: corre
// dentro del servidor.
import pool from './db.js'
import { ahora, sumarDias, fechaTexto } from './agenda.js'
import { notificar } from '../services/pushService.js'

export const PRONTO = 3
export const diasEntre = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5)
const dias = (n) => `${n} ${n === 1 ? 'día' : 'días'}`

/** Lo que falta hacer hasta dentro de PRONTO días. tecnicoId null = todos */
export async function vencimientos(tecnicoId = null, hoy = ahora().fecha) {
  const hasta = sumarDias(hoy, PRONTO), de = tecnicoId ? ' AND x.tecnico_id = ?' : ''
  const [rows] = await pool.query(
    `SELECT x.*, t.nombre AS tecnico, p.nombre AS lugar, p.direccion, COALESCE(cf.nombre, u.nombre) AS cliente FROM (
       SELECT 'visita' AS tipo, v.id, v.tecnico_asignado_id AS tecnico_id, DATE_FORMAT(COALESCE(v.fecha_confirmada, v.fecha_solicitada), '%Y-%m-%d') AS fecha, v.hora,
              COALESCE(v.franja_confirmada, v.franja) AS franja, v.estado, v.propiedad_id, COALESCE(tv.nombre, 'Visita técnica') AS titulo
       FROM visitas_tecnicas v LEFT JOIN tipos_trabajo tv ON tv.id = v.tipo_trabajo_id
       WHERE v.estado IN ('pendiente', 'confirmada') AND COALESCE(v.fecha_confirmada, v.fecha_solicitada) <= ?
       UNION ALL
       SELECT 'trabajo', j.id, j.tecnico_id, DATE_FORMAT(j.fecha_inicio, '%Y-%m-%d'),
              (SELECT ta.hora FROM turnos_agendados ta WHERE ta.trabajo_id = j.id AND ta.estado <> 'cancelado' ORDER BY ta.id DESC LIMIT 1), NULL, j.estado, j.propiedad_id, COALESCE(j.titulo, tj.nombre, 'Trabajo')
       FROM trabajos_cliente j LEFT JOIN tipos_trabajo tj ON tj.id = j.tipo_trabajo_id
       WHERE j.estado = 'agendado' AND j.fecha_inicio IS NOT NULL AND j.fecha_inicio <= ?
     ) x JOIN propiedades p ON p.id = x.propiedad_id JOIN clientes c ON c.id = p.cliente_id JOIN users u ON u.id = c.user_id
     LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id LEFT JOIN users t ON t.id = x.tecnico_id
     WHERE 1 = 1${de} ORDER BY x.fecha, x.hora IS NULL, x.hora, x.id`, tecnicoId ? [hasta, hasta, tecnicoId] : [hasta, hasta])
  const r = { hoy_fecha: hoy, atrasado: [], hoy: [], pronto: [], sin_resolver: 0 }
  for (const x of rows) {
    x.dias = diasEntre(hoy, x.fecha)
    r[x.dias < 0 ? 'atrasado' : x.dias === 0 ? 'hoy' : 'pronto'].push(x)
    if (!x.tecnico_id || (x.tipo === 'visita' && x.estado === 'pendiente')) r.sin_resolver++   // falta técnico o confirmar
  }
  return r
}

// Una vez por persona, por día y por clase, aunque haya dos procesos o se reinicie
async function primeraVez(userId, fecha, clase) {
  const [r] = await pool.query(`INSERT IGNORE INTO avisos_diarios (user_id, fecha, clase) VALUES (?, ?, ?)`, [userId, fecha, clase])
  return r.affectedRows > 0
}
// Un atraso se recuerda al 1°, 2° y 4° día y después una vez por semana: insistir todos los días cansa
const tocaRecordar = (x) => { const n = -x.dias; return n === 1 || n === 2 || n === 4 || n % 7 === 0 }
const nombrar = (l) => l.slice(0, 2).map(x => `${x.titulo} en ${x.lugar}`).join(', ') + (l.length > 2 ? ` y ${l.length - 2} más` : '')
const abrir = (l) => (l.length === 1 ? [l[0].tipo, l[0].id] : ['vencimientos', null])

/** Cada mañana (8 a 11): lo de hoy, lo atrasado y lo que vence pronto */
export async function resumenManana(reloj = ahora()) {
  const { fecha, min } = reloj
  if (min < 8 * 60 || min > 11 * 60) return 0
  const todo = await vencimientos(null, fecha), manana = todo.pronto.filter(x => x.dias === 1)
  const por = new Map()
  for (const [k, l] of [['atrasado', todo.atrasado], ['hoy', todo.hoy], ['pronto', todo.pronto]]) for (const x of l) if (x.tecnico_id) {
    if (!por.has(x.tecnico_id)) por.set(x.tecnico_id, { atrasado: [], hoy: [], pronto: [] })
    por.get(x.tecnico_id)[k].push(x)
  }
  let n = 0
  for (const [id, m] of por) {
    const recordar = m.atrasado.some(tocaRecordar)
    if (!recordar && !m.hoy.length && !m.pronto.some(x => x.dias === 1)) continue
    if (!(await primeraVez(id, fecha, 'manana'))) continue
    const partes = [
      m.atrasado.length ? `Atrasado: ${nombrar(m.atrasado)}.` : null,
      m.hoy.length ? `Hoy: ${m.hoy.slice(0, 3).map(x => [x.hora, x.lugar].filter(Boolean).join(' ')).join(', ')}${m.hoy.length > 3 ? ` y ${m.hoy.length - 3} más` : ''}.` : null,
      m.pronto.length ? `En los próximos ${PRONTO} días: ${m.pronto.length}.` : null,
    ].filter(Boolean)
    const l = m.atrasado.length ? m.atrasado : m.hoy.length ? m.hoy : m.pronto
    await notificar(id, m.atrasado.length ? `Tenés ${m.atrasado.length} ${m.atrasado.length === 1 ? 'atrasado' : 'atrasados'}` : m.hoy.length ? `Hoy tenés ${m.hoy.length}` : 'Se viene trabajo', partes.join(' '), ...abrir(l)).catch(() => {})
    n++
  }
  // Administración: lo atrasado de todos y lo que está por llegar sin técnico o sin confirmar
  const verdes = [...todo.hoy, ...manana].filter(x => !x.tecnico_id || (x.tipo === 'visita' && x.estado === 'pendiente'))
  if (todo.atrasado.some(tocaRecordar) || verdes.length) {
    const [admins] = await pool.query(`SELECT id FROM users WHERE rol IN ('admin', 'superadmin') AND activo = 1`)
    const partes = [
      todo.atrasado.length ? `Atrasado: ${nombrar(todo.atrasado)}.` : null,
      verdes.length ? `Para hoy o mañana sin confirmar o sin técnico: ${nombrar(verdes)}.` : null,
    ].filter(Boolean).join(' ')
    for (const a of admins) if (await primeraVez(a.id, fecha, 'manana-admin')) {
      await notificar(a.id, todo.atrasado.length ? `${todo.atrasado.length} sin cerrar y con la fecha pasada` : 'Falta resolver turnos', partes, ...abrir([...todo.atrasado, ...verdes])).catch(() => {}); n++
    }
  }
  return n
}

/** A la noche (19:30 a 21:30): lo de hoy que sigue abierto, antes de que se atrase */
export async function cierreDelDia(reloj = ahora()) {
  const { fecha, min } = reloj
  if (min < 19 * 60 + 30 || min > 21 * 60 + 30) return 0
  const por = new Map()
  for (const x of (await vencimientos(null, fecha)).hoy) if (x.tecnico_id) por.set(x.tecnico_id, [...(por.get(x.tecnico_id) || []), x])
  let n = 0
  for (const [id, l] of por) {
    if (!(await primeraVez(id, fecha, 'noche'))) continue
    await notificar(id, l.length === 1 ? 'Quedó algo sin cerrar' : `Quedaron ${l.length} sin cerrar`, `${nombrar(l)}. Si ya está hecho, cerralo. Si no se pudo, avisá para darle otro día.`, ...abrir(l)).catch(() => {})
    n++
  }
  return n
}

/**
 * Cierra una visita y deja asentado cuándo se cargó y cuándo se hizo.
 * hecha: 'turno' (el día que tocaba), 'hoy' o AAAA-MM-DD. Sin dato y con atraso queda
 * en blanco: no se inventa. Devuelve los días de atraso.
 */
export async function asentarRealizada(visitaId, hecha) {
  const hoy = ahora().fecha
  const [[v]] = await pool.query(`SELECT DATE_FORMAT(COALESCE(fecha_confirmada, fecha_solicitada), '%Y-%m-%d') AS turno FROM visitas_tecnicas WHERE id = ?`, [visitaId])
  if (!v) return 0
  const tarde = v.turno < hoy
  const el = hecha === 'hoy' || !tarde ? hoy : hecha === 'turno' ? v.turno : /^\d{4}-\d{2}-\d{2}$/.test(hecha || '') && hecha >= v.turno && hecha <= hoy ? hecha : null
  await pool.query(`UPDATE visitas_tecnicas SET estado = 'realizada', cerrada_el = ?, fecha_realizada = ? WHERE id = ?`, [hoy, el, visitaId])
  return tarde ? { cargada: diasEntre(v.turno, hoy), hecha: el ? diasEntre(v.turno, el) : null, turno: fechaTexto(v.turno) } : null
}
export const textoAtraso = (a) => (!a ? '' : a.hecha ? ` Se hizo con ${dias(a.hecha)} de atraso (era para el ${a.turno}).` : ` Se cargó ${dias(a.cargada)} después de la fecha (${a.turno}).`)
