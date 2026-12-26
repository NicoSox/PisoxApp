// src/controllers/equipoController.js
// Equipos: quiénes van a cada trabajo, equipos fijos, compras de la obra, el
// registro propio de cada uno y lo que se le paga al equipo.
import crypto from 'crypto'
import pool from '../utils/db.js'
import { ahora, esFecha } from '../utils/agenda.js'
import { MEDIOS, pesos } from '../utils/cobros.js'
import { acomodarEquipo, acomodar, asignacion, equipoFijoDe, ocupados, tramosDe, repartos, repartoDe, guardarReparto, fijarReparto, reglas, r2, junta, SQL_ACOMPANAN, SQL_VOY } from '../utils/equipo.js'
import { sueldos, formasDe, formaEl } from '../utils/sueldos.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

const esAdmin = (u) => ['admin', 'superadmin'].includes(u.rol)
const esSuper = (u) => u.rol === 'superadmin'
// Todo lo que define plata lo cambia solo el superadmin; si alguien toca algo que la mueve, se entera
async function avisarSuper(quien, titulo, cuerpo, tipo, id) {
  const [l] = await pool.query(`SELECT id FROM users WHERE rol = 'superadmin' AND activo = 1 AND id <> ?`, [quien])
  for (const s of l) await notificar(s.id, titulo, cuerpo, tipo, id).catch(() => {})
}
const STAFF = ['tecnico', 'relevador', 'admin', 'superadmin']
const mal = (texto, status = 400, mas = {}) => Object.assign(new Error(texto), { status, mas })
const corta = (v, n) => String(v ?? '').trim().slice(0, n)
const numeros = (v) => [...new Set([].concat(v || []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
const plata = (v) => { const m = Math.round(Number(v) * 100) / 100; return m > 0 && m < 1e10 ? m : null }
const enMes = (v) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? v : ahora().fecha.slice(0, 7))

async function abrir(req) {
  const tipo = req.params.tipo
  if (!['visita', 'trabajo'].includes(tipo)) throw mal('No encontrado', 404)
  const a = await asignacion(tipo, Number(req.params.id) || 0)
  if (!a) throw mal('No encontrado', 404)
  const [van] = await pool.query(`SELECT e.user_id AS id, u.nombre, u.telefono FROM equipo_trabajo e JOIN users u ON u.id = e.user_id WHERE e.tipo = ? AND e.ref_id = ? AND e.acompana = 1 ORDER BY u.nombre`, [tipo, a.id])
  const admin = esAdmin(req.user), soy = req.user.id === a.encargado_id ? 'encargado' : van.some(v => v.id === req.user.id) ? 'acompanante' : null
  return { a, van, admin, soy }
}
// Lo que puede ver cada uno: administración todo; el que fue, su parte
function visto(r, req) {
  if (!r) return null
  if (esAdmin(req.user)) return r
  const mio = r.participantes.find(p => p.user_id === req.user.id)
  return mio ? { hecho: r.hecho, cliente: r.cliente, mio } : null
}

// GET /api/equipo/:tipo/:id
export async function verEquipo(req, res) {
  const { a, van, admin, soy } = await abrir(req)
  const R = await reglas(), fijo = await equipoFijoDe(a.encargado_id)
  const faltan = fijo && !a.manual && !a.hecho && (a.tipo === 'trabajo' || fijo.en_visitas) ? fijo.miembros.filter(m => !van.some(v => v.id === m.user_id)) : []
  const por = faltan.length ? await ocupados(faltan.map(m => m.user_id), await tramosDe(a), a.tipo, a.id) : new Map()
  const r = a.tipo === 'trabajo' && (admin || soy || req.user.id === R.jefe_id) ? await repartoDe(a.id) : null
  res.json({
    encargado: a.encargado_id ? { id: a.encargado_id, nombre: a.encargado, telefono: a.encargado_tel } : null, acompanan: van, manual: a.manual, equipo_fijo: fijo?.nombre || null,
    no_pueden: faltan.filter(m => por.has(m.user_id)).map(m => ({ nombre: m.nombre, motivo: por.get(m.user_id) })), soy,
    puede_editar: !a.caido && (admin || (soy === 'encargado' && R.encargado_elige && !a.hecho)), puede_repartir: esSuper(req.user) && a.tipo === 'trabajo' && !a.caido, reparto: visto(r, req), puede_pagar: esSuper(req.user) || (admin && R.admin_paga),
  })
}

// GET /api/equipo/:tipo/:id/personas — a quién se puede sumar, y quién está ocupado
export async function personas(req, res) {
  const { a, admin, soy } = await abrir(req)
  if (!admin && soy !== 'encargado') return res.status(403).json({ error: 'Sin permisos' })
  const [l] = await pool.query(`SELECT id, nombre, rol FROM users WHERE activo = 1 AND rol IN (?) AND id <> ? ORDER BY rol IN ('admin', 'superadmin'), nombre`, [STAFF, a.encargado_id || 0])
  const no = a.hecho ? new Map() : await ocupados(l.map(x => x.id), await tramosDe(a), a.tipo, a.id)
  res.json(l.map(x => ({ ...x, ocupado: no.get(x.id) || null })))
}

// PUT /api/equipo/:tipo/:id { acompanan?: [ids], automatico?: bool, porcentajes?: { id: pct } | null, base?: number | null }
export async function guardarEquipo(req, res) {
  const { a, van, admin, soy } = await abrir(req), b = req.body, R = await reglas()
  if (a.caido) throw mal('Ese trabajo está cancelado')
  if (!admin && !(soy === 'encargado' && R.encargado_elige && !a.hecho)) throw mal('Quién va lo define administración', 403)
  if (!esSuper(req.user) && (b.porcentajes !== undefined || b.base !== undefined)) throw mal('El reparto lo cambia solo el admin general', 403)
  const tabla = a.tipo === 'visita' ? 'visitas_tecnicas' : 'trabajos_cliente'

  // Se controla todo antes de tocar nada
  let ids = null
  if (b.acompanan !== undefined && !b.automatico) {
    ids = numeros(b.acompanan).filter(i => i !== a.encargado_id)
    if (ids.length > 20) throw mal('Es demasiada gente para un trabajo')
    const [ok] = ids.length ? await pool.query(`SELECT id FROM users WHERE id IN (?) AND rol IN (?) AND (activo = 1 OR id IN (?))`, [ids, STAFF, [0, ...van.map(v => v.id)]]) : [[]]
    if (ok.length !== ids.length) throw mal('Esa persona ya no está en el equipo')
  }
  const antes = a.tipo === 'trabajo' && !esSuper(req.user) ? await repartoDe(a.id) : null      // para avisar si cambia la plata
  let pct = null
  if (b.porcentajes) {
    if (a.tipo !== 'trabajo' || !a.encargado_id) throw mal('Primero asigná un encargado')
    const gente = new Set([a.encargado_id, ...(ids || van.map(v => v.id)), ...(R.jefe_id ? [R.jefe_id] : [])])
    pct = new Map(Object.entries(b.porcentajes).map(([k, v]) => [Number(k), Math.round(Number(v) * 100) / 100]))
    if ([...pct].some(([k, v]) => !gente.has(k) || !(v >= 0 && v <= 100))) throw mal('Revisá los porcentajes: van de 0 a 100')
    if (r2([...pct.values()].reduce((s, v) => s + v, 0)) > 100) throw mal('Entre todos pasan el 100 %')
  }
  if (b.base !== undefined && b.base !== null && !(Number(b.base) >= 0 && Number(b.base) < 1e10)) throw mal('El monto no es válido')
  // Al que ya se le pagó algo de este trabajo no se lo puede sacar
  if (ids && a.tipo === 'trabajo') {
    const fuera = van.filter(v => !ids.includes(v.id))
    if (fuera.length) {
      const [[p]] = await pool.query(`SELECT u.nombre FROM pagos_equipo p JOIN users u ON u.id = p.user_id WHERE p.trabajo_id = ? AND p.anulado_el IS NULL AND p.concepto = 'parte' AND p.user_id IN (?) LIMIT 1`, [a.id, fuera.map(v => v.id)])
      if (p) throw mal(`A ${p.nombre} ya se le pagó por este trabajo. Anulá ese pago primero.`)
    }
  }

  if (b.automatico) {
    if (a.hecho) throw mal('El trabajo ya se terminó: elegí a mano quiénes fueron')
    await pool.query(`UPDATE ${tabla} SET equipo_manual = 0 WHERE id = ?`, [a.id])
  } else if (ids) {
    const cambia = ids.length !== van.length || ids.some(i => !van.some(v => v.id === i))
    await pool.query(`UPDATE ${tabla} SET equipo_manual = 1 WHERE id = ?`, [a.id])
    if (cambia) {
      if (a.tipo === 'trabajo') await guardarReparto(a.id, null, null)
      await pool.query(`DELETE FROM equipo_trabajo WHERE tipo = ? AND ref_id = ? AND acompana = 1${ids.length ? ' AND user_id NOT IN (?)' : ''}`, [a.tipo, a.id, ids])
      for (const i of ids) await pool.query(`INSERT INTO equipo_trabajo (tipo, ref_id, user_id, acompana, agregado_por) VALUES (?, ?, ?, 1, ?) ON DUPLICATE KEY UPDATE acompana = 1`, [a.tipo, a.id, i, req.user.id])
      if (!a.hecho) for (const v of van.filter(x => !ids.includes(x.id) && x.id !== req.user.id)) await notificar(v.id, 'Ya no vas a ese trabajo', `"${a.titulo}" (${a.lugar}): no hace falta que vayas.`, a.tipo, a.id).catch(() => {})
    }
  }
  if (b.base !== undefined && a.tipo === 'trabajo') await pool.query(`UPDATE trabajos_cliente SET reparto_base = ? WHERE id = ?`, [b.base === null ? null : r2(b.base), a.id])
  await acomodarEquipo(a.tipo, a.id, { quien: req.user.id })
  if (pct) await guardarReparto(a.id, a.encargado_id, pct, true)
  else if (b.porcentajes === null && a.tipo === 'trabajo') await guardarReparto(a.id, null, null)
  if (a.tipo === 'trabajo' && a.hecho) await fijarReparto(a.id)
  if (antes && (antes.hecho || antes.modo === 'a_mano') && !antes.anterior) {
    const parte = (r) => JSON.stringify(r?.participantes.filter(p => p.porcentaje).map(p => [p.user_id, p.porcentaje]).sort((x, y) => x[0] - y[0]))
    if (parte(antes) !== parte(await repartoDe(a.id))) await avisarSuper(req.user.id, 'Cambió un reparto', `${req.user.nombre} cambió quiénes ${a.hecho ? 'fueron' : 'van'} a "${a.titulo}" (${a.lugar}) y el reparto se volvió a calcular.`, 'trabajo', a.id)
  }
  if (!admin) {
    const [n] = await pool.query(`SELECT u.nombre FROM equipo_trabajo e JOIN users u ON u.id = e.user_id WHERE e.tipo = ? AND e.ref_id = ? AND e.acompana = 1`, [a.tipo, a.id])
    await notificarAdmins('Cambió quiénes van', `${req.user.nombre} ${n.length ? `va con ${junta(n.map(x => x.nombre))}` : 'va solo'} a "${a.titulo}" (${a.lugar}).`, a.tipo, a.id).catch(() => {})
  }
  const no = ids?.length && !a.hecho ? await ocupados(ids, await tramosDe(a), a.tipo, a.id) : new Map()
  const [us] = no.size ? await pool.query(`SELECT id, nombre FROM users WHERE id IN (?)`, [[...no.keys()]]) : [[]]
  res.json({ ok: true, ocupados: us.map(u => ({ nombre: u.nombre, motivo: no.get(u.id) })) })
}

// POST /api/equipo/:tipo/:id/no-puedo { motivo } — el que acompaña avisa que no puede ir
export async function noPuedo(req, res) {
  const { a, soy } = await abrir(req), motivo = corta(req.body.motivo, 200)
  if (soy !== 'acompanante' || a.hecho || a.caido) throw mal('No tenés asignado ese trabajo', 404)
  if (!motivo) throw mal('Contanos por qué')
  const txt = `${req.user.nombre} no puede ir a "${a.titulo}" (${a.lugar}): ${motivo}`
  await notificarAdmins('Un acompañante no puede ir', txt, a.tipo, a.id)
  if (a.encargado_id) await notificar(a.encargado_id, 'Un compañero no puede ir', txt, a.tipo, a.id).catch(() => {})
  res.json({ ok: true })
}

// ── Equipos fijos (binomios, cuadrillas) ─────────────────────────────────────
export async function listarFijos(_req, res) {
  const [e] = await pool.query(`SELECT f.id, f.nombre, f.encargado_id, u.nombre AS encargado, u.activo AS encargado_activo, f.porcentaje, f.en_visitas, f.activo FROM equipos_fijos f JOIN users u ON u.id = f.encargado_id ORDER BY f.activo DESC, f.nombre`)
  const [m] = await pool.query(`SELECT m.equipo_id, m.user_id AS id, u.nombre, u.activo, m.porcentaje FROM equipos_miembros m JOIN users u ON u.id = m.user_id ORDER BY u.nombre`)
  const [p] = await pool.query(`SELECT id, nombre, rol FROM users WHERE activo = 1 AND rol IN (?) ORDER BY nombre`, [STAFF])
  const n = (v) => (v == null ? null : Number(v))
  res.json({ equipos: e.map(x => ({ ...x, porcentaje: n(x.porcentaje), en_visitas: !!x.en_visitas, activo: !!x.activo, encargado_activo: !!x.encargado_activo, miembros: m.filter(y => y.equipo_id === x.id).map(({ equipo_id, ...y }) => ({ ...y, activo: !!y.activo, porcentaje: n(y.porcentaje) })) })), personas: p, reglas: await reglas() })
}
async function leerFijo(body, id = 0) {
  const nombre = corta(body.nombre, 80), encargado = Number(body.encargado_id) || 0, activo = body.activo !== false
  const m = (Array.isArray(body.miembros) ? body.miembros : []).map(x => ({ id: Number(x.id) || 0, pct: x.porcentaje })).filter(x => x.id && x.id !== encargado)
  const ids = m.map(x => x.id)
  if (!nombre) throw mal('Poné un nombre')
  if (!ids.length || new Set(ids).size !== ids.length) throw mal('Elegí con quién va')
  const [us] = await pool.query(`SELECT id, nombre, rol FROM users WHERE id IN (?) AND activo = 1`, [[encargado, ...ids]])
  if (us.find(u => u.id === encargado)?.rol !== 'tecnico') throw mal('El encargado tiene que ser un técnico activo: a él se le asignan los trabajos')
  if (us.length !== ids.length + 1 || us.some(u => !STAFF.includes(u.rol))) throw mal('Alguno de los elegidos ya no está activo')
  if (activo) {
    const [ya] = await pool.query(
      `SELECT u.nombre, f.nombre AS equipo FROM equipos_fijos f JOIN (SELECT id AS equipo_id, encargado_id AS user_id FROM equipos_fijos UNION ALL SELECT equipo_id, user_id FROM equipos_miembros) x ON x.equipo_id = f.id JOIN users u ON u.id = x.user_id
       WHERE f.activo = 1 AND f.id <> ? AND x.user_id IN (?) LIMIT 1`, [id, [encargado, ...ids]])
    if (ya.length) throw mal(`${ya[0].nombre} ya está en "${ya[0].equipo}"`)
  }
  let pct = null
  if (body.porcentaje != null) {
    pct = r2(body.porcentaje)
    const l = [pct, ...m.map(x => r2(x.pct))]
    if (l.some(v => !(v >= 0 && v <= 100)) || r2(l.reduce((a, v) => a + v, 0)) > 100) throw mal('Los porcentajes no pueden pasar el 100 %')
  }
  return { nombre, encargado, activo, visitas: body.en_visitas !== false, pct, m }
}
async function guardarFijo(id, x) {
  const con = await pool.getConnection()
  try {
    await con.beginTransaction()
    const datos = [x.nombre, x.encargado, x.pct, x.visitas ? 1 : 0, x.activo ? 1 : 0]
    if (id) await con.query(`UPDATE equipos_fijos SET nombre = ?, encargado_id = ?, porcentaje = ?, en_visitas = ?, activo = ? WHERE id = ?`, [...datos, id])
    else id = (await con.query(`INSERT INTO equipos_fijos (nombre, encargado_id, porcentaje, en_visitas, activo) VALUES (?, ?, ?, ?, ?)`, datos))[0].insertId
    await con.query(`DELETE FROM equipos_miembros WHERE equipo_id = ?`, [id])
    await con.query(`INSERT INTO equipos_miembros (equipo_id, user_id, porcentaje) VALUES ?`, [x.m.map(y => [id, y.id, x.pct == null ? null : r2(y.pct)])])
    await con.commit()
  } catch (e) { await con.rollback(); throw e } finally { con.release() }
  return id
}
// Lo que ya tenían asignado y no se hizo se acomoda al equipo nuevo
async function repasarDe(ids) {
  const [l] = await pool.query(
    `SELECT 'visita' AS tipo, id FROM visitas_tecnicas WHERE tecnico_asignado_id IN (?) AND estado IN ('pendiente', 'confirmada') AND equipo_manual = 0
     UNION ALL SELECT 'trabajo', id FROM trabajos_cliente WHERE tecnico_id IN (?) AND estado IN ('presupuestado', 'aprobado', 'agendado', 'en_curso', 'reprogramar') AND equipo_manual = 0`, [ids, ids])
  for (const x of l) await acomodar(x.tipo, x.id)
  return l.length
}
export async function crearFijo(req, res) {
  if (!esSuper(req.user) && req.body.porcentaje != null) throw mal('Los porcentajes los pone solo el admin general', 403)
  const x = await leerFijo(req.body), id = await guardarFijo(0, x)
  res.status(201).json({ id, repasados: await repasarDe([x.encargado]) })
}
export async function editarFijo(req, res) {
  const [[e]] = await pool.query(`SELECT id, encargado_id, porcentaje FROM equipos_fijos WHERE id = ?`, [Number(req.params.id) || 0])
  if (!e) throw mal('Ese equipo no existe', 404)
  const x = await leerFijo(req.body, e.id)
  if (!esSuper(req.user)) {
    const [m] = await pool.query(`SELECT user_id, porcentaje FROM equipos_miembros WHERE equipo_id = ?`, [e.id]), n = (v) => (v == null ? null : r2(v))
    const firma = (enc, p, l) => JSON.stringify([p == null ? null : [enc, r2(p)], p == null ? null : l.map(y => [y[0], n(y[1])]).sort((s, t) => s[0] - t[0])])
    if (firma(e.encargado_id, e.porcentaje, m.map(y => [y.user_id, y.porcentaje])) !== firma(x.encargado, x.pct, x.m.map(y => [y.id, y.pct]))) throw mal('Este equipo tiene un reparto propio: lo cambia solo el admin general', 403)
  }
  await guardarFijo(e.id, x)
  res.json({ ok: true, repasados: await repasarDe([...new Set([e.encargado_id, x.encargado])]) })
}
export async function borrarFijo(req, res) {
  const [[e]] = await pool.query(`SELECT id, encargado_id FROM equipos_fijos WHERE id = ?`, [Number(req.params.id) || 0])
  if (!e) throw mal('Ese equipo no existe', 404)
  await pool.query(`DELETE FROM equipos_fijos WHERE id = ?`, [e.id])
  res.json({ ok: true, repasados: await repasarDe([e.encargado_id]) })
}

// ── Compras de la obra ───────────────────────────────────────────────────────
const PAGO = { propio: 'de su bolsillo', empresa: 'con plata de la empresa', cliente: 'lo pagó el cliente' }
export async function listarGastos(req, res) {
  const { a, admin, soy } = await abrir(req)
  if (a.tipo !== 'trabajo' || !(admin || soy === 'encargado')) return res.status(403).json({ error: 'Sin permisos' })
  const [l] = await pool.query(
    `SELECT g.id, g.user_id, u.nombre AS quien, g.detalle, g.monto, DATE_FORMAT(g.fecha, '%Y-%m-%d') AS fecha, g.pago, g.foto_url,
            (SELECT DATE_FORMAT(MAX(p.fecha), '%Y-%m-%d') FROM pagos_equipo p WHERE p.gasto_id = g.id AND p.anulado_el IS NULL) AS devuelto_el
     FROM gastos_trabajo g JOIN users u ON u.id = g.user_id WHERE g.trabajo_id = ? AND g.anulado_el IS NULL ORDER BY g.fecha, g.id`, [a.id])
  res.json({ gastos: l.map(g => ({ ...g, monto: r2(g.monto) })), puede_cargar: !a.caido && (admin || !['presupuestando', 'presupuestado'].includes(a.estado)) })
}
export async function cargarGasto(req, res) {
  const { a, admin, soy } = await abrir(req), b = req.body, hoy = ahora().fecha
  if (a.tipo !== 'trabajo' || !(admin || soy === 'encargado')) throw mal('Las compras las carga el encargado', 403)
  if (a.caido) throw mal('Ese trabajo está cancelado')
  const monto = plata(b.monto), detalle = corta(b.detalle, 200), fecha = b.fecha || hoy, pago = PAGO[b.pago] ? b.pago : null
  if (!detalle) throw mal('Poné qué se compró')
  if (!monto) throw mal('Escribí cuánto costó')
  if (!pago) throw mal('Elegí con qué plata se pagó')
  if (!esFecha(fecha) || fecha > hoy) throw mal('La fecha no puede ser futura')
  // Administración puede cargarlo a nombre de otro del equipo
  let de = req.user.id
  if (admin && Number(b.user_id)) { const [[u]] = await pool.query(`SELECT id FROM users WHERE id = ? AND rol IN (?)`, [Number(b.user_id), STAFF]); if (!u) throw mal('Esa persona no existe'); de = u.id }
  const [r] = await pool.query(`INSERT INTO gastos_trabajo (trabajo_id, user_id, detalle, monto, fecha, pago, foto_url, cargado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [a.id, de, detalle, monto, fecha, pago, corta(b.foto_url, 500) || null, req.user.id])
  if (!admin) await notificarAdmins('Compra para un trabajo', `${req.user.nombre}: ${detalle}, ${pesos(monto)} ${PAGO[pago]}. "${a.titulo}" (${a.lugar}).`, 'trabajo', a.id).catch(() => {})
  res.status(201).json({ id: r.insertId, ok: true })
}
export async function anularGasto(req, res) {
  const [[g]] = await pool.query(`SELECT g.id, g.cargado_por, g.trabajo_id, t.tecnico_id, t.estado, EXISTS (SELECT 1 FROM pagos_equipo p WHERE p.gasto_id = g.id AND p.anulado_el IS NULL) AS devuelto FROM gastos_trabajo g JOIN trabajos_cliente t ON t.id = g.trabajo_id WHERE g.id = ? AND g.anulado_el IS NULL`, [Number(req.params.id) || 0])
  if (!g || !(esAdmin(req.user) || (g.cargado_por === req.user.id && g.estado !== 'completado'))) throw mal('Esa compra no existe o ya no la podés borrar', 404)
  if (g.devuelto) throw mal('Esa compra ya se le devolvió. Anulá ese pago primero.')
  await pool.query(`UPDATE gastos_trabajo SET anulado_el = UTC_TIMESTAMP(), anulado_por = ? WHERE id = ?`, [req.user.id, g.id])
  res.json({ ok: true })
}

// ── Pendiente de pago ────────────────────────────────────────────────────────
// Partes de trabajos terminados y compras de su bolsillo. Sin userId, de todos.
async function pendientes(userId = null, conSueldos = true) {
  const R = await reglas()
  const [ts] = await pool.query(`SELECT t.id FROM trabajos_cliente t WHERE t.estado = 'completado' AND (t.fecha_fin >= ? OR t.fecha_fin IS NULL)${userId ? ` AND (t.tecnico_id = ? OR ? = ? OR EXISTS (SELECT 1 FROM equipo_trabajo e WHERE e.tipo = 'trabajo' AND e.ref_id = t.id AND e.user_id = ?))` : ''}`, [R.desde, ...(userId ? [userId, userId, R.jefe_id || 0, userId] : [])])
  const [gs] = await pool.query(
    `SELECT g.id AS gasto_id, g.user_id, u.nombre, g.monto, g.detalle, DATE_FORMAT(g.fecha, '%Y-%m-%d') AS fecha, t.id AS trabajo_id, t.titulo, p.nombre AS lugar FROM gastos_trabajo g JOIN users u ON u.id = g.user_id JOIN trabajos_cliente t ON t.id = g.trabajo_id JOIN propiedades p ON p.id = t.propiedad_id
     WHERE g.pago = 'propio' AND g.anulado_el IS NULL${userId ? ' AND g.user_id = ?' : ''} AND NOT EXISTS (SELECT 1 FROM pagos_equipo x WHERE x.gasto_id = g.id AND x.anulado_el IS NULL) ORDER BY g.fecha`, userId ? [userId] : [])
  const l = []
  for (const r of (await repartos(ts.map(t => t.id))).values()) for (const p of r.participantes) {
    if ((userId && p.user_id !== userId) || !(p.falta > 0) || !['a_pagar', 'espera_cliente'].includes(p.estado)) continue
    l.push({ tipo: 'parte', user_id: p.user_id, nombre: p.nombre, trabajo_id: r.id, titulo: r.titulo, lugar: r.lugar, fecha: r.fecha, porcentaje: p.porcentaje, monto: p.falta, listo: p.estado === 'a_pagar', espera: p.estado === 'a_pagar' ? null : 'cliente', cliente: r.cliente })
  }
  if (conSueldos) for (const s of await sueldos(userId)) if (s.falta > 0) l.push({ tipo: 'sueldo', user_id: s.user_id, nombre: s.nombre, periodo: s.periodo, titulo: s.titulo, fecha: s.hasta, monto: s.falta, total: s.monto, pagado: s.pagado, calculado: s.calculado, ajustado: s.ajustado, parcial: s.parcial, nota: s.nota, listo: s.listo, espera: s.listo ? null : 'periodo' })
  return [...l, ...gs.map(g => ({ tipo: 'compra', ...g, monto: r2(g.monto), listo: true }))].sort((x, y) => String(x.fecha).localeCompare(String(y.fecha)))
}
const sumar = (l, f = () => true) => r2(l.filter(f).reduce((a, x) => a + (x.monto || 0), 0))

// GET /api/equipo/pagos — administración: a quién se le debe y por qué
export async function listarPagos(req, res) {
  const jefe = esSuper(req.user), l = await pendientes(null, jefe), R = await reglas(), gente = new Map()      // los sueldos los ve solo el superadmin
  for (const { user_id, nombre, ...x } of l) { if (!gente.has(user_id)) gente.set(user_id, { id: user_id, nombre, items: [] }); gente.get(user_id).items.push(x) }
  const [h] = await pool.query(
    `SELECT p.lote, p.user_id, u.nombre, SUM(p.monto) AS monto, COUNT(*) AS cuantos, MAX(p.medio) AS medio, DATE_FORMAT(MAX(p.fecha), '%Y-%m-%d') AS fecha, MAX(p.nota) AS nota, MAX(r.nombre) AS registro, MAX(p.anulado_el IS NOT NULL) AS anulado, MAX(p.anulado_motivo) AS anulado_motivo, GROUP_CONCAT(IF(p.concepto = 'sueldo', 'Sueldo', t.titulo) ORDER BY p.id SEPARATOR ' · ') AS por
     FROM pagos_equipo p JOIN users u ON u.id = p.user_id LEFT JOIN users r ON r.id = p.registrado_por LEFT JOIN trabajos_cliente t ON t.id = p.trabajo_id ${jefe ? '' : "WHERE NOT EXISTS (SELECT 1 FROM pagos_equipo z WHERE z.lote = p.lote AND z.concepto = 'sueldo')"} GROUP BY p.lote, p.user_id, u.nombre ORDER BY MAX(p.id) DESC LIMIT 60`)
  const [[s]] = await pool.query(`SELECT COUNT(*) AS n FROM trabajos_cliente t WHERE t.estado = 'completado' AND t.fecha_fin >= ? AND t.precio IS NULL AND t.presupuesto_id IS NULL AND t.cobro_cerrado = 0`, [R.desde])
  res.json({
    personas: [...gente.values()].map(g => ({ ...g, listo: sumar(g.items, x => x.listo), espera: sumar(g.items, x => x.espera === 'cliente') })).sort((a, b) => b.listo - a.listo || a.nombre.localeCompare(b.nombre)),
    puede_pagar: jefe || R.admin_paga, listo: sumar(l, x => x.listo), espera: sumar(l, x => x.espera === 'cliente'), sin_precio: Number(s.n), reglas: R, historial: h.map(x => ({ ...x, monto: r2(x.monto), cuantos: Number(x.cuantos), anulado: !!x.anulado })), medios: MEDIOS,
  })
}

// POST /api/equipo/pagos { user_id, medio, fecha?, nota?, items: [{ trabajo_id, monto? } | { gasto_id }] }
export async function pagar(req, res) {
  const u = Number(req.body.user_id) || 0, medio = MEDIOS.includes(req.body.medio) ? req.body.medio : null, hoy = ahora().fecha, fecha = req.body.fecha || hoy
  const pide = Array.isArray(req.body.items) ? req.body.items.slice(0, 200) : [], jefe = esSuper(req.user)
  if (!jefe && !(await reglas()).admin_paga) throw mal('Los pagos al equipo los anota solo el admin general', 403)
  if (!jefe && pide.some(x => x.periodo)) throw mal('Los sueldos los paga solo el admin general', 403)
  if (!pide.length) throw mal('Elegí qué le pagás')
  if (!medio) throw mal('Elegí cómo le pagás')
  if (!esFecha(fecha) || fecha > hoy) throw mal('La fecha no puede ser futura')
  const con = await pool.getConnection()
  try {
    // Dos personas pagando a la vez no pagan dos veces lo mismo
    const [[k]] = await con.query(`SELECT GET_LOCK('pisox_pagos', 15) AS ok`)
    if (k?.ok !== 1) throw mal('Hay otro pago guardándose, probá de nuevo', 503)
    const [en] = await pool.query(`SELECT id FROM trabajos_cliente WHERE id IN (?) AND estado <> 'cancelado'`, [[0, ...numeros(pide.map(x => x.trabajo_id))]])
    const deben = await pendientes(u), rs = await repartos(en.map(x => x.id)), filas = [], lote = crypto.randomUUID()
    const nota = corta(req.body.nota, 300) || null
    for (const x of pide) {
      if (x.periodo) {
        const s = deben.find(d => d.tipo === 'sueldo' && d.periodo === x.periodo), m = x.monto == null ? s?.monto : plata(x.monto)
        if (!s) throw mal('Ese sueldo ya estaba pagado. Actualizá la pantalla.', 409)
        if (!m) throw mal('El monto no es válido')
        if (m > s.monto + 0.009) throw mal(`De ese sueldo le faltan ${pesos(s.monto)}`)
        if (!filas.some(f => f[10] === s.periodo)) filas.push([null, u, 'sueldo', null, m, medio, fecha, nota, lote, req.user.id, s.periodo])
        continue
      }
      if (x.gasto_id) {
        const g = deben.find(d => d.tipo === 'compra' && d.gasto_id === Number(x.gasto_id))
        if (!g) throw mal('Una de las compras ya estaba devuelta. Actualizá la pantalla.', 409)
        if (!filas.some(f => f[3] === g.gasto_id)) filas.push([g.trabajo_id, u, 'compra', g.gasto_id, g.monto, medio, fecha, nota, lote, req.user.id, null])
        continue
      }
      const r = rs.get(Number(x.trabajo_id)), p = r?.participantes.find(q => q.user_id === u), monto = x.monto == null ? p?.falta : plata(x.monto)
      if (!p || p.estado === 'anterior' || !(p.falta > 0)) throw mal(`"${r?.titulo || 'Ese trabajo'}" no tiene nada pendiente para esa persona. Actualizá la pantalla.`, 409)
      if (!monto) throw mal('El monto no es válido')
      if (monto > p.falta + 0.009) throw mal(`De "${r.titulo}" le faltan ${pesos(p.falta)}`)
      if (filas.some(f => f[0] === r.id && f[2] === 'parte')) continue
      await fijarReparto(r.id)
      filas.push([r.id, u, 'parte', null, monto, medio, fecha, nota, lote, req.user.id, null])
    }
    await pool.query(`INSERT INTO pagos_equipo (trabajo_id, user_id, concepto, gasto_id, monto, medio, fecha, nota, lote, registrado_por, periodo) VALUES ?`, [filas])
    const total = r2(filas.reduce((s, f) => s + f[4], 0))
    if (u !== req.user.id) await notificar(u, 'Te pagaron', `${pesos(total)} (${medio}) por ${filas.length === 1 ? (filas[0][2] === 'sueldo' ? `el ${deben.find(d => d.periodo === filas[0][10]).titulo.toLowerCase()}` : `"${(rs.get(filas[0][0]) || deben.find(d => d.trabajo_id === filas[0][0]))?.titulo}"`) : `${filas.length} cosas`}. Mirá el detalle en Mi registro.`, 'registro', null).catch(() => {})
    res.status(201).json({ ok: true, lote, total })
  } finally { await con.query(`SELECT RELEASE_LOCK('pisox_pagos')`).catch(() => {}); con.release() }
}
export async function anularPagoEquipo(req, res) {
  const motivo = corta(req.body?.motivo, 200), jefe = esSuper(req.user)
  if (!jefe && !(await reglas()).admin_paga) throw mal('Los pagos al equipo los cambia solo el admin general', 403)
  if (!motivo) throw mal('Poné por qué lo anulás')
  const [[p]] = await pool.query(`SELECT user_id, SUM(monto) AS total, MAX(concepto = 'sueldo') AS sueldo FROM pagos_equipo WHERE lote = ? AND anulado_el IS NULL GROUP BY user_id`, [corta(req.params.lote, 40)])
  if (!p || (p.sueldo && !jefe)) throw mal('Ese pago no existe o ya estaba anulado', 404)
  await pool.query(`UPDATE pagos_equipo SET anulado_el = UTC_TIMESTAMP(), anulado_por = ?, anulado_motivo = ? WHERE lote = ? AND anulado_el IS NULL`, [req.user.id, motivo, corta(req.params.lote, 40)])
  if (p.user_id !== req.user.id) await notificar(p.user_id, 'Se anuló un pago', `${pesos(p.total)}: ${motivo}`, 'registro', null).catch(() => {})
  res.json({ ok: true })
}

// GET /api/equipo/registro?mes=YYYY-MM[&user_id=] — a qué fue cada uno, y si se le pagó
export async function registro(req, res) {
  const id = esAdmin(req.user) && Number(req.query.user_id) ? Number(req.query.user_id) : req.user.id, mes = enMes(req.query.mes), ini = `${mes}-01`
  const [[u]] = await pool.query(`SELECT id, nombre, rol FROM users WHERE id = ? AND rol IN (?)`, [id, STAFF])
  if (!u) throw mal('No encontrado', 404)
  const lugar = `p.nombre AS lugar, p.direccion, COALESCE(cf.nombre, cu.nombre) AS cliente`, casa = `JOIN propiedades p ON p.id = x.propiedad_id JOIN clientes c ON c.id = x.cliente_id JOIN users cu ON cu.id = c.user_id LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id`
  const [ts] = await pool.query(
    `SELECT x.id, x.titulo, x.estado, tt.icono, tt.nombre AS rubro, x.tecnico_id AS encargado_id, e.nombre AS encargado, DATE_FORMAT(IF(x.estado = 'completado', COALESCE(x.fecha_fin, x.fecha_inicio), x.fecha_inicio), '%Y-%m-%d') AS fecha, ${lugar}, ${SQL_ACOMPANAN('trabajo', 'x.id')} AS acompanan, ${SQL_VOY('trabajo', 'x.id')} AS acompane
     FROM trabajos_cliente x ${casa} LEFT JOIN tipos_trabajo tt ON tt.id = x.tipo_trabajo_id LEFT JOIN users e ON e.id = x.tecnico_id
     WHERE x.estado IN ('agendado', 'en_curso', 'completado') AND IF(x.estado = 'completado', COALESCE(x.fecha_fin, x.fecha_inicio), x.fecha_inicio) >= ? AND IF(x.estado = 'completado', COALESCE(x.fecha_fin, x.fecha_inicio), x.fecha_inicio) < ? + INTERVAL 1 MONTH
       AND (x.tecnico_id = ? OR EXISTS (SELECT 1 FROM equipo_trabajo q WHERE q.tipo = 'trabajo' AND q.ref_id = x.id AND q.user_id = ? AND (q.acompana = 1 OR q.porcentaje > 0)))`, [id, ini, ini, id, id])
  const [vs] = await pool.query(
    `SELECT x.id, COALESCE(tt.nombre, 'Visita técnica') AS titulo, x.estado, tt.icono, x.tecnico_asignado_id AS encargado_id, e.nombre AS encargado, DATE_FORMAT(COALESCE(x.fecha_confirmada, x.fecha_solicitada), '%Y-%m-%d') AS fecha, ${lugar}, ${SQL_ACOMPANAN('visita', 'x.id')} AS acompanan, ${SQL_VOY('visita', 'x.id')} AS acompane
     FROM visitas_tecnicas x ${casa} LEFT JOIN tipos_trabajo tt ON tt.id = x.tipo_trabajo_id LEFT JOIN users e ON e.id = x.tecnico_asignado_id
     WHERE x.estado IN ('confirmada', 'realizada') AND COALESCE(x.fecha_confirmada, x.fecha_solicitada) >= ? AND COALESCE(x.fecha_confirmada, x.fecha_solicitada) < ? + INTERVAL 1 MONTH AND (x.tecnico_asignado_id = ? OR ${SQL_VOY('visita', 'x.id')})`, [id, ini, ini, id, id])
  const [[m]] = await pool.query(`SELECT COUNT(DISTINCT fecha) AS n FROM asistencias WHERE user_id = ? AND presente = 1 AND fecha >= ? AND fecha < ? + INTERVAL 1 MONTH`, [id, ini, ini])
  const [gs] = await pool.query(
    `SELECT g.id, g.detalle, g.monto, DATE_FORMAT(g.fecha, '%Y-%m-%d') AS fecha, t.id AS trabajo_id, t.titulo, (SELECT DATE_FORMAT(MAX(p.fecha), '%Y-%m-%d') FROM pagos_equipo p WHERE p.gasto_id = g.id AND p.anulado_el IS NULL) AS devuelto_el
     FROM gastos_trabajo g JOIN trabajos_cliente t ON t.id = g.trabajo_id WHERE g.user_id = ? AND g.pago = 'propio' AND g.anulado_el IS NULL AND g.fecha >= ? AND g.fecha < ? + INTERVAL 1 MONTH ORDER BY g.fecha DESC, g.id DESC`, [id, ini, ini])
  const [pg] = await pool.query(
    `SELECT lote, SUM(monto) AS monto, COUNT(*) AS cuantos, MAX(medio) AS medio, MAX(concepto = 'sueldo') AS sueldo, DATE_FORMAT(MAX(fecha), '%Y-%m-%d') AS fecha FROM pagos_equipo WHERE user_id = ?${id === req.user.id || esSuper(req.user) ? '' : " AND concepto <> 'sueldo'"} AND anulado_el IS NULL AND fecha >= ? AND fecha < ? + INTERVAL 1 MONTH GROUP BY lote ORDER BY MAX(fecha) DESC, MAX(id) DESC`, [id, ini, ini])
  // El sueldo lo ve cada uno y el superadmin; otro admin no
  const veSueldo = id === req.user.id || esSuper(req.user), hoy = ahora().fecha, forma = veSueldo ? formaEl((await formasDe([id])).get(id), hoy) : null
  const sus = veSueldo ? (await sueldos(id)).filter(s => s.hasta.slice(0, 7) === mes && s.estado !== 'sin_monto') : []
  const rs = await repartos(ts.map(t => t.id)), deben = await pendientes(id, veSueldo)
  const rol = (x) => (x.encargado_id === id ? 'encargado' : x.acompane ? 'acompanante' : 'reparto')
  const sin = ({ acompane, encargado_id, ...x }) => x
  const trabajos = ts.map(t => { const r = rs.get(t.id), p = r?.participantes.find(q => q.user_id === id); return { tipo: 'trabajo', ...sin(t), rol: rol(t), cliente_pago: r?.cliente || null, parte: p ? { porcentaje: p.porcentaje, monto: p.monto, pagado: p.pagado, falta: p.falta, pagado_el: p.pagado_el, estado: p.estado } : null } })
  const visitas = vs.map(v => ({ tipo: 'visita', ...sin(v), rol: rol(v) })), hechos = trabajos.filter(t => t.estado === 'completado' && !['anterior', 'sin_precio', 'sin_definir', 'con_sueldo'].includes(t.parte?.estado))
  res.json({
    persona: u, mes, forma, sueldos: sus.map(({ user_id, nombre, ...s }) => s), items: [...trabajos, ...visitas].sort((a, b) => b.fecha.localeCompare(a.fecha) || b.id - a.id),
    compras: gs.map(g => ({ ...g, monto: r2(g.monto) })), pagos: pg.map(p => ({ ...p, monto: r2(p.monto), cuantos: Number(p.cuantos), sueldo: !!Number(p.sueldo) })),
    totales: { trabajos: trabajos.filter(t => t.estado === 'completado').length, visitas: visitas.filter(v => v.estado === 'realizada').length, meli: Number(m.n), ganado: r2(hechos.reduce((s, t) => s + (t.parte?.monto || 0), 0) + sus.filter(s => s.listo).reduce((a, s) => a + s.monto, 0)), cobrado: r2(pg.reduce((s, p) => s + Number(p.monto), 0)) },
    deben: { listo: sumar(deben, x => x.listo), espera: sumar(deben, x => x.espera === 'cliente') },
  })
}
