// src/utils/equipo.js
// ─────────────────────────────────────────────────────────────────────────────
// Quiénes van a cada visita y trabajo, y cómo se reparte (dic 2026).
//   · El técnico asignado es siempre el ENCARGADO: habla con soporte y con el
//     cliente, sube las fotos, carga las compras y lo termina.
//   · Los demás lo acompañan: les ocupa la agenda y lo ven en su app.
//   · Con un equipo fijo (un binomio), al asignar al encargado van todos solos.
//     A mano se puede armar cualquier grupo para cada trabajo.
//   · El reparto sale del precio menos el IVA y los materiales. Al terminar el
//     trabajo queda fijo: cambiar la regla después no toca lo ya hecho.
// ─────────────────────────────────────────────────────────────────────────────
import pool from './db.js'
import { ahora, aHora, fechaTexto, cargarMeli, diaMeli } from './agenda.js'
import { SQL_CUENTA, armarCuenta } from './cobros.js'
import { formasDe, soloSueldo } from './sueldos.js'
import { notificar } from '../services/pushService.js'

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100
const HECHO = ['realizada', 'completado'], CAIDO = ['cancelada', 'cancelado']
const junta = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} y ${l.at(-1)}` : l[0] || '')

// Los nombres de los que acompañan, para sumar a cualquier consulta
export const SQL_ACOMPANAN = (tipo, col) => `(SELECT GROUP_CONCAT(ue.nombre ORDER BY ue.nombre SEPARATOR ', ') FROM equipo_trabajo et JOIN users ue ON ue.id = et.user_id WHERE et.tipo = '${tipo}' AND et.ref_id = ${col} AND et.acompana = 1)`
export const SQL_VOY = (tipo, col) => `EXISTS (SELECT 1 FROM equipo_trabajo ev WHERE ev.tipo = '${tipo}' AND ev.ref_id = ${col} AND ev.acompana = 1 AND ev.user_id = ?)`

export async function asignacion(tipo, refId, db = pool) {
  const [[x]] = tipo === 'visita'
    ? await db.query(
      `SELECT v.id, v.tecnico_asignado_id AS encargado_id, v.equipo_manual AS manual, v.estado, COALESCE(tt.nombre, 'Visita técnica') AS titulo, p.nombre AS lugar, u.nombre AS encargado, u.telefono AS encargado_tel
       FROM visitas_tecnicas v JOIN propiedades p ON p.id = v.propiedad_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id LEFT JOIN users u ON u.id = v.tecnico_asignado_id WHERE v.id = ?`, [refId])
    : await db.query(
      `SELECT t.id, t.tecnico_id AS encargado_id, t.equipo_manual AS manual, t.estado, COALESCE(t.titulo, 'Trabajo') AS titulo, p.nombre AS lugar, t.reparto_de, u.nombre AS encargado, u.telefono AS encargado_tel
       FROM trabajos_cliente t JOIN propiedades p ON p.id = t.propiedad_id LEFT JOIN users u ON u.id = t.tecnico_id WHERE t.id = ?`, [refId])
  return x ? { ...x, tipo, manual: !!x.manual, hecho: HECHO.includes(x.estado), caido: CAIDO.includes(x.estado) } : null
}

/** El equipo fijo que lleva esa persona, con los que siguen activos */
export async function equipoFijoDe(userId, db = pool) {
  if (!userId) return null
  const [[e]] = await db.query(`SELECT id, nombre, porcentaje, en_visitas FROM equipos_fijos WHERE encargado_id = ? AND activo = 1 LIMIT 1`, [userId])
  if (!e) return null
  const [m] = await db.query(`SELECT m.user_id, m.porcentaje, u.nombre FROM equipos_miembros m JOIN users u ON u.id = m.user_id WHERE m.equipo_id = ? AND u.activo = 1 ORDER BY u.nombre`, [e.id])
  return { ...e, miembros: m }
}

/** Por qué no podría ir cada uno en esos horarios (solo los que tienen algo): Map id → motivo */
export async function ocupados(ids, tramos, tipo, refId) {
  const no = new Map()
  if (!ids.length || !tramos.length) return no
  const dias = [...new Set(tramos.map(t => t.fecha))]
  const [[aus], [bl], meli] = await Promise.all([
    pool.query(`SELECT user_id, DATE_FORMAT(fecha_desde, '%Y-%m-%d') AS d, DATE_FORMAT(fecha_hasta, '%Y-%m-%d') AS h FROM solicitudes_ausencia WHERE estado = 'aprobada' AND user_id IN (?) AND fecha_hasta >= ?`, [ids, dias[0]]),
    pool.query(`SELECT tecnico_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, desde, hasta FROM agenda_bloques WHERE tecnico_id IN (?) AND fecha IN (?) AND NOT (tipo = ? AND ref_id = ?)`, [ids, dias, tipo, refId]),
    cargarMeli(ids),
  ])
  const corta = (f) => `${Number(f.slice(8))}/${Number(f.slice(5, 7))}`
  for (const id of ids) {
    for (const f of dias) if (aus.some(a => a.user_id === id && a.d <= f && a.h >= f)) { no.set(id, `Está de licencia el ${corta(f)}`); break }
    if (!no.has(id)) for (const f of dias) if (diaMeli(meli, id, f)) { no.set(id, `Va a Mercado Libre el ${corta(f)}`); break }
    if (!no.has(id)) { const x = bl.find(b => b.tecnico_id === id && tramos.some(t => t.fecha === b.fecha && t.desde < b.hasta && t.hasta > b.desde)); if (x) no.set(id, `Tiene otra cosa el ${corta(x.fecha)} a las ${aHora(x.desde)}`) }
  }
  return no
}
const bloquesDe = async (tipo, refId) => (await pool.query(`SELECT id, tecnico_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, desde, hasta, avisado FROM agenda_bloques WHERE tipo = ? AND ref_id = ? ORDER BY fecha, desde`, [tipo, refId]))[0]
export const tramosDe = async (a) => (await bloquesDe(a.tipo, a.id)).filter(b => b.tecnico_id === a.encargado_id)

/**
 * Deja a los acompañantes como corresponde: suma el equipo fijo del encargado,
 * les ocupa la agenda igual que a él y les avisa lo que cambió. Se puede llamar
 * las veces que haga falta: si está todo bien, no hace nada.
 */
export async function acomodarEquipo(tipo, refId, { quien = null } = {}) {
  const a = await asignacion(tipo, Number(refId) || 0)
  if (!a) return
  const deEl = await tramosDe(a)
  const [antes] = await pool.query(`SELECT id, user_id, acompana, porcentaje, avisado FROM equipo_trabajo WHERE tipo = ? AND ref_id = ?`, [tipo, a.id])
  const van = antes.filter(x => x.acompana)
  let salen = van.filter(x => x.user_id === a.encargado_id), entran = []       // pasó a ser el encargado
  if (!a.manual && !a.hecho && !a.caido) {
    const f = await equipoFijoDe(a.encargado_id)
    const todos = f && (tipo === 'trabajo' || f.en_visitas) ? f.miembros.map(m => m.user_id).filter(id => id !== a.encargado_id) : []
    const no = await ocupados(todos, deEl, tipo, a.id), quiere = todos.filter(id => !no.has(id))
    entran = quiere.filter(id => !van.some(x => x.user_id === id))
    salen = van.filter(x => !quiere.includes(x.user_id))
  }
  if (salen.length) await pool.query(`DELETE FROM equipo_trabajo WHERE id IN (?)`, [salen.map(x => x.id)])
  for (const id of entran) await pool.query(`INSERT INTO equipo_trabajo (tipo, ref_id, user_id, acompana) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE acompana = 1`, [tipo, a.id, id])
  // Cambió la gente o el encargado: el reparto se vuelve a calcular
  if (tipo === 'trabajo' && !a.hecho && a.reparto_de && (salen.length || entran.length || a.reparto_de !== a.encargado_id)) await soltarReparto(a.id)

  // La agenda de los que acompañan es la misma que la del encargado
  const [ahoraVan] = await pool.query(`SELECT e.id, e.user_id, e.avisado, u.nombre FROM equipo_trabajo e JOIN users u ON u.id = e.user_id WHERE e.tipo = ? AND e.ref_id = ? AND e.acompana = 1 ORDER BY u.nombre`, [tipo, a.id])
  const otros = (await bloquesDe(tipo, a.id)).filter(b => b.tecnico_id !== a.encargado_id)
  const k = (t, b) => `${t}|${b.fecha}|${b.desde}|${b.hasta}`
  const hay = otros.map(b => k(b.tecnico_id, b)).sort().join(), va = ahoraVan.flatMap(x => deEl.map(b => k(x.user_id, b))).sort().join()
  if (hay !== va) {
    if (otros.length) await pool.query(`DELETE FROM agenda_bloques WHERE id IN (?)`, [otros.map(b => b.id)])
    const filas = ahoraVan.flatMap(x => deEl.map(b => [x.user_id, b.fecha, b.desde, b.hasta, tipo, a.id, b.avisado]))
    if (filas.length) await pool.query(`INSERT INTO agenda_bloques (tecnico_id, fecha, desde, hasta, tipo, ref_id, avisado) VALUES ?`, [filas])
  }

  // Avisos: solo si cambió algo para esa persona
  if (a.hecho) return
  const hoy = ahora().fecha, b = deEl[0], cuando = b ? `${b.fecha} ${aHora(b.desde)}` : null, futuro = !b || b.fecha >= hoy
  const dicho = b ? `el ${fechaTexto(b.fecha)} a las ${aHora(b.desde)}` : 'cuando tenga fecha', que = `"${a.titulo}" (${a.lugar})`
  const avisar = (id, t, c) => (id === quien || !futuro ? null : notificar(id, t, c, tipo, a.id).catch(() => {}))
  for (const x of salen) if (x.user_id !== a.encargado_id && !a.caido) await avisar(x.user_id, 'Ya no vas a ese trabajo', `${que}: no hace falta que vayas.`)
  for (const x of ahoraVan) {
    const nota = a.caido ? 'caido' : cuando || 'sin fecha'
    if (x.avisado === nota) continue
    await pool.query(`UPDATE equipo_trabajo SET avisado = ? WHERE id = ?`, [nota, x.id])
    if (a.caido) await avisar(x.user_id, 'Se canceló', `${que} no se hace.`)
    else if (!x.avisado) await avisar(x.user_id, a.encargado ? `Vas con ${a.encargado}` : 'Te sumaron a un trabajo', `${que}, ${dicho}.`)
    else if (cuando) await avisar(x.user_id, 'Se movió un turno', `${que}: ahora es ${dicho}.`)
    else await avisar(x.user_id, 'Quedó sin fecha', `${que}: te avisamos cuando tenga día nuevo.`)
  }
}
export const acomodar = (tipo, id, op) => acomodarEquipo(tipo, id, op).catch(e => console.error('[equipo]', tipo, id, e.message))

/** Red de seguridad: por si un turno se movió por otro camino, o cambió un equipo fijo */
export async function repasarEquipos() {
  const [l] = await pool.query(
    `SELECT 'visita' AS tipo, v.id FROM visitas_tecnicas v WHERE v.estado IN ('pendiente', 'confirmada', 'reprogramar')
       AND (EXISTS (SELECT 1 FROM equipo_trabajo e WHERE e.tipo = 'visita' AND e.ref_id = v.id) OR EXISTS (SELECT 1 FROM equipos_fijos f WHERE f.encargado_id = v.tecnico_asignado_id AND f.activo = 1))
     UNION ALL SELECT 'trabajo', t.id FROM trabajos_cliente t WHERE t.estado IN ('presupuestado', 'aprobado', 'agendado', 'en_curso', 'reprogramar')
       AND (EXISTS (SELECT 1 FROM equipo_trabajo e WHERE e.tipo = 'trabajo' AND e.ref_id = t.id) OR EXISTS (SELECT 1 FROM equipos_fijos f WHERE f.encargado_id = t.tecnico_id AND f.activo = 1))`)
  for (const x of l) await acomodar(x.tipo, x.id)
  // Lo que se terminó por otro camino, o antes de elegir la regla, también queda fijo
  const [t] = await pool.query(`SELECT id FROM trabajos_cliente WHERE estado = 'completado' AND reparto_de IS NULL AND tecnico_id IS NOT NULL AND fecha_fin >= ? LIMIT 100`, [(await reglas()).desde])
  for (const x of t) await fijarReparto(x.id)
  return l.length
}

// ── Reparto ──────────────────────────────────────────────────────────────────
export async function reglas() {
  const [l] = await pool.query(`SELECT clave, valor FROM configuracion WHERE clave IN ('reparto_jefe_id', 'reparto_jefe_pct', 'reparto_jefe_siempre', 'reparto_iva', 'reparto_desde', 'encargado_elige', 'reparto_activo', 'admin_paga_equipo')`)
  const c = Object.fromEntries(l.map(x => [x.clave, x.valor])), id = Number(c.reparto_jefe_id) || null
  const [[j]] = id ? await pool.query(`SELECT id, nombre FROM users WHERE id = ? AND activo = 1`, [id]) : [[]]
  const pct = Number(String(c.reparto_jefe_pct ?? '60').replace(',', '.'))
  return { jefe_id: j?.id || null, jefe: j?.nombre || null, jefe_pct: pct >= 0 && pct <= 100 ? pct : 60, jefe_siempre: c.reparto_jefe_siempre === '1', iva: c.reparto_iva !== '0', desde: c.reparto_desde || '2000-01-01', encargado_elige: c.encargado_elige === '1', activo: c.reparto_activo !== '0', admin_paga: c.admin_paga_equipo === '1' }
}
// Lo que falta hasta 100 en partes iguales, sin perder centésimos
function iguales(ids, total) {
  const uno = Math.floor(total * 100 / ids.length) / 100
  return new Map(ids.map((id, i) => [id, i ? uno : r2(total - uno * (ids.length - 1))]))
}
/** Qué porcentaje le toca a cada uno: { modo, pct: Map } */
// aSueldo: los que cobran sueldo no entran, y su parte queda para la empresa
function porRegla(encargadoId, ids, fijo, R, aSueldo) {
  if (ids.length && (!R.activo || ids.every(i => aSueldo.has(i)))) return { modo: 'sueldo', pct: new Map(ids.map(i => [i, 0])) }
  const r = segunRegla(encargadoId, ids, fijo, R)
  return { ...r, pct: new Map([...r.pct].map(([i, p]) => [i, aSueldo.has(i) ? 0 : p])) }
}
function segunRegla(encargadoId, ids, fijo, R) {
  if (fijo && fijo.porcentaje != null && ids.length === fijo.miembros.length + 1 && fijo.miembros.every(m => ids.includes(m.user_id)))
    return { modo: 'equipo', pct: new Map([[encargadoId, Number(fijo.porcentaje)], ...fijo.miembros.map(m => [m.user_id, Number(m.porcentaje) || 0])]) }
  const todos = R.jefe_id && R.jefe_siempre && !ids.includes(R.jefe_id) ? [...ids, R.jefe_id] : ids
  if (!todos.length) return { modo: 'sin_definir', pct: new Map() }
  if (todos.length === 1) return { modo: 'solo', pct: new Map([[todos[0], 100]]) }
  if (!R.jefe_id) return { modo: 'sin_definir', pct: new Map() }
  if (!todos.includes(R.jefe_id)) return { modo: 'iguales', pct: iguales(todos, 100) }
  return { modo: 'jefe', pct: new Map([[R.jefe_id, R.jefe_pct], ...iguales(todos.filter(i => i !== R.jefe_id), r2(100 - R.jefe_pct))]) }
}

/** El reparto completo de esos trabajos: Map id → { base, participantes, ... } */
export async function repartos(ids) {
  const res = new Map()
  if (!ids.length) return res
  const R = await reglas()
  const [[cuentas], [mas], [gente], [gastos], [pagos], [fijos]] = await Promise.all([
    pool.query(`${SQL_CUENTA} WHERE t.id IN (?)`, [ids]),
    pool.query(`SELECT t.id, t.reparto_base, t.reparto_manual, t.reparto_de, u.nombre AS encargado, pr.incluir_materiales, pr.subtotal_materiales, pr.iva_porcentaje FROM trabajos_cliente t LEFT JOIN users u ON u.id = t.tecnico_id LEFT JOIN presupuestos pr ON pr.id = t.presupuesto_id WHERE t.id IN (?)`, [ids]),
    pool.query(`SELECT e.ref_id, e.user_id, e.acompana, e.porcentaje, u.nombre FROM equipo_trabajo e JOIN users u ON u.id = e.user_id WHERE e.tipo = 'trabajo' AND e.ref_id IN (?) ORDER BY u.nombre`, [ids]),
    pool.query(`SELECT trabajo_id, SUM(monto) AS total FROM gastos_trabajo WHERE trabajo_id IN (?) AND anulado_el IS NULL AND pago <> 'cliente' GROUP BY trabajo_id`, [ids]),
    pool.query(`SELECT p.trabajo_id, p.user_id, SUM(p.monto) AS total, DATE_FORMAT(MAX(p.fecha), '%Y-%m-%d') AS ultimo, u.nombre FROM pagos_equipo p JOIN users u ON u.id = p.user_id WHERE p.trabajo_id IN (?) AND p.concepto = 'parte' AND p.anulado_el IS NULL GROUP BY p.trabajo_id, p.user_id, u.nombre`, [ids]),
    pool.query(`SELECT f.encargado_id, f.porcentaje, m.user_id, m.porcentaje AS suyo FROM equipos_fijos f JOIN equipos_miembros m ON m.equipo_id = f.id JOIN users u ON u.id = m.user_id AND u.activo = 1 WHERE f.activo = 1`),
  ])
  const formas = await formasDe(), hoy = ahora().fecha
  for (const fila of cuentas) {
    const c = armarCuenta(fila), x = mas.find(m => m.id === c.id), suyos = gente.filter(g => g.ref_id === c.id), van = suyos.filter(g => g.acompana && g.user_id !== c.tecnico_id)
    const ids_ = [...(c.tecnico_id ? [c.tecnico_id] : []), ...van.map(v => v.user_id)], hecho = c.estado === 'completado'
    const miembros = fijos.filter(f => f.encargado_id === c.tecnico_id)
    // Vale cómo cobraba cada uno el día que se terminó (o va a cobrar ese día)
    const dia = hecho ? c.fecha_fin || hoy : c.fecha_inicio > hoy ? c.fecha_inicio : hoy, aSueldo = new Set([...formas].filter(([, l]) => soloSueldo(l, dia)).map(([i]) => i))
    const fijado = !!x.reparto_de && x.reparto_de === c.tecnico_id
    const regla = fijado ? { modo: x.reparto_manual ? 'a_mano' : 'fijado', pct: new Map(suyos.filter(s => s.porcentaje != null).map(s => [s.user_id, Number(s.porcentaje)])) }
      : porRegla(c.tecnico_id, ids_, miembros.length ? { porcentaje: miembros[0].porcentaje, miembros: miembros.map(m => ({ user_id: m.user_id, porcentaje: m.suyo })) } : null, R, aSueldo)

    // De cuánto se reparte
    const comprados = r2(gastos.find(g => g.trabajo_id === c.id)?.total), previstos = x.incluir_materiales ? r2(x.subtotal_materiales) : 0
    const materiales = hecho ? comprados || previstos : Math.max(comprados, previstos)
    const alic = R.iva && !c.precio_propio ? Number(x.iva_porcentaje) || 0 : 0, iva = c.total != null && alic ? r2(c.total - c.total / (1 + alic / 100)) : 0
    const aMano = x.reparto_base != null, base = aMano ? r2(x.reparto_base) : c.total == null ? null : Math.max(r2(c.total - iva - materiales), 0)
    const cliente = c.cobro_cerrado ? 'pagado' : c.total == null ? 'sin_precio' : c.saldo <= 0 ? 'pagado' : c.pagado > 0 ? 'parcial' : 'debe'
    const anterior = hecho && !!c.fecha_fin && c.fecha_fin < R.desde

    const nombres = new Map([...suyos.map(s => [s.user_id, s.nombre]), ...pagos.filter(p => p.trabajo_id === c.id).map(p => [p.user_id, p.nombre]), [c.tecnico_id, x.encargado], [R.jefe_id, R.jefe]])
    const todos = [...new Set([...ids_, ...regla.pct.keys(), ...pagos.filter(p => p.trabajo_id === c.id).map(p => p.user_id)])]
    const participantes = todos.map(id => {
      const p = pagos.find(q => q.trabajo_id === c.id && q.user_id === id), pct = regla.modo === 'sin_definir' ? null : regla.pct.get(id) ?? 0
      const monto = pct == null || base == null ? null : r2(base * pct / 100), pagado = r2(p?.total), falta = monto == null ? null : Math.max(r2(monto - pagado), 0)
      const estado = !pct && !pagado && aSueldo.has(id) ? 'con_sueldo' : anterior && !pagado ? 'anterior' : monto == null ? (pct == null ? 'sin_definir' : 'sin_precio') : monto > 0 && !falta ? 'pagado' : !monto ? 'sin_parte' : !hecho ? 'en_marcha' : cliente === 'pagado' ? 'a_pagar' : 'espera_cliente'
      return { user_id: id, nombre: nombres.get(id) || '—', encargado: id === c.tecnico_id, fue: ids_.includes(id), porcentaje: pct, monto, pagado, falta, pagado_el: p?.ultimo || null, estado }
    })
    const suma = r2([...regla.pct.values()].reduce((a, v) => a + v, 0))
    res.set(c.id, {
      id: c.id, titulo: c.titulo, estado: c.estado, lugar: c.lugar, para: c.para, fecha: hecho ? c.fecha_fin || c.fecha_inicio : c.fecha_inicio, cliente, hecho, anterior,
      total: c.total, cobrado: c.pagado, saldo: c.saldo, base, base_a_mano: aMano, iva, materiales, materiales_de: comprados && materiales === comprados ? 'comprados' : 'presupuestados', comprados, previstos,
      modo: regla.modo, participantes, empresa: regla.modo === 'sin_definir' || suma >= 100 ? null : { porcentaje: r2(100 - suma), monto: base == null ? null : r2(base * (100 - suma) / 100) },
    })
  }
  return res
}
export const repartoDe = async (id) => (await repartos([Number(id) || 0])).get(Number(id)) || null

const soltarReparto = async (id) => { await pool.query(`UPDATE equipo_trabajo SET porcentaje = NULL WHERE tipo = 'trabajo' AND ref_id = ?`, [id]); await pool.query(`DELETE FROM equipo_trabajo WHERE tipo = 'trabajo' AND ref_id = ? AND acompana = 0`, [id]); await pool.query(`UPDATE trabajos_cliente SET reparto_de = NULL, reparto_manual = 0 WHERE id = ?`, [id]) }
/** Deja anotado el porcentaje de cada uno en ese trabajo */
export async function guardarReparto(id, encargadoId, pct, manual) {
  await soltarReparto(id)
  if (!encargadoId || !pct) return
  for (const [u, p] of pct) await pool.query(`INSERT INTO equipo_trabajo (tipo, ref_id, user_id, acompana, porcentaje) VALUES ('trabajo', ?, ?, 0, ?) ON DUPLICATE KEY UPDATE porcentaje = VALUES(porcentaje)`, [id, u, p])
  await pool.query(`UPDATE trabajos_cliente SET reparto_de = ?, reparto_manual = ? WHERE id = ?`, [encargadoId, manual ? 1 : 0, id])
}
/** Al terminar (o al primer pago): lo que decía la regla queda fijo para este trabajo */
export async function fijarReparto(id) {
  const r = await repartoDe(id), e = r?.participantes.find(p => p.encargado)
  if (!r || !e || ['a_mano', 'fijado', 'sin_definir'].includes(r.modo)) return
  await guardarReparto(r.id, e.user_id, new Map(r.participantes.filter(p => p.porcentaje).map(p => [p.user_id, p.porcentaje])), false)
}
export { junta, r2 }
