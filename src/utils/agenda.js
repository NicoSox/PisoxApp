// src/utils/agenda.js
// ─────────────────────────────────────────────────────────────────────────────
// Agenda de los técnicos (dic 2026). Cada visita o trabajo ocupa bloques reales
// de hora y duración (tabla agenda_bloques), dentro del horario de trabajo que
// configura superadmin. Antes solo se guardaba "mañana/tarde" y al agendar no
// se descontaba el tiempo: se podían encimar trabajos.
//   · Lo que entra en una franja va entero en esa franja (no se parte).
//   · Lo que es más largo arranca al principio de una franja y sigue en la
//     siguiente y en los próximos días laborales libres del técnico.
//   · Nadie pasa el máximo de horas por día (8), contando los viajes.
//   · Los trabajos largos (instalaciones) arrancan temprano: uno a la mañana y
//     otro a la tarde.
//   · Entre una casa y otra tiene que alcanzar el tiempo de viaje.
//   · Si administración le asignó un técnico al cliente, va ese (o solo ese).
//   · Después, los técnicos favoritos del cliente, siempre que tengan lugar.
//   · Si no, se elige primero al que vive en la zona; si está ocupado, al que ya anda
//     cerca ese día; y a igualdad, al que menos se desvía y menos carga tiene.
//   · Los días de Mercado Libre van aparte: ese día no se le da calle.
// ─────────────────────────────────────────────────────────────────────────────
import pool from './db.js'
import { filtroEspecialidad } from './especialidades.js'
import { getSemanaCiclo } from '../controllers/scheduleMLController.js'
import { cargarZonas, lugar, lugarDe, minutosViaje } from './viajes.js'

export const FRANJAS = ['mañana', 'tarde']
const PASO = 30            // los turnos arrancan cada media hora
const ZONA_HORARIA = 'America/Argentina/Tucuman'

export const aMin = (hhmm) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '')); return m ? +m[1] * 60 + +m[2] : null }
export const aHora = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

// Fechas siempre como texto YYYY-MM-DD (en UTC para sumar días sin corrimientos)
export const sumarDias = (f, n) => { const d = new Date(`${f}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const diaSemana = (f) => new Date(`${f}T00:00:00Z`).getUTCDay()
export const esFecha = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || '')) && !Number.isNaN(Date.parse(`${f}T00:00:00Z`))

// Fecha y minuto del día en Tucumán, sin depender del reloj del servidor
export function ahora() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date()).map(x => [x.type, x.value]))
  return { fecha: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute }
}

export async function configAgenda() {
  const [rows] = await pool.query(`SELECT clave, valor FROM configuracion`)
  const c = Object.fromEntries(rows.map(r => [r.clave, r.valor]))
  const tramo = (k, desde, hasta) => {
    const a = aMin(c[`horario_${k}_desde`]) ?? desde, b = aMin(c[`horario_${k}_hasta`]) ?? hasta
    return b > a ? [a, b] : [desde, hasta]
  }
  const dias = (k) => new Set(String(c[k] || '1,2,3,4,5').split(',').map(n => parseInt(n, 10)).filter(Number.isFinite))
  const num = (k, def) => { const n = parseInt(c[k], 10); return Number.isFinite(n) && n >= 0 ? n : def }
  const [fer] = await pool.query(`SELECT DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, nombre FROM feriados WHERE se_trabaja = 0`)
  const horas = parseFloat(String(c.horas_max_dia || '').replace(',', '.'))
  return {
    franjas: { 'mañana': tramo('manana', 480, 720), tarde: tramo('tarde', 780, 1020) },
    laborales: dias('dias_laborales'), relevamiento: dias('dias_relevamiento'),
    durVisita: Math.max(num('duracion_relevamiento', 60), 15),
    antMin: num('anticipacion_minima_dias', 1), antMax: num('anticipacion_maxima_dias', 30),
    radioLlegada: Math.max(num('radio_llegada_metros', 150), 30),
    largo: (parseFloat(String(c.trabajo_largo_horas ?? '3').replace(',', '.')) || 24) * 60, largoTope: num('trabajo_largo_tope', 60),
    maxDia: Math.round((horas >= 1 && horas <= 16 ? horas : 8) * 60),
    viajes: String(c.considerar_viajes ?? '1') !== '0', kmh: Math.min(Math.max(num('velocidad_kmh', 25), 5), 90),
    pico: Math.min(num('trafico_pico', 40), 300), margen: Math.min(num('margen_viaje', 10), 60),
    picos: String(c.horas_pico ?? '07:00-09:00, 12:00-14:00, 17:00-20:30').split(',').map(t => t.split('-').map(x => aMin(x.trim()))).filter(([a, b]) => a != null && b > a),
    avisarSalida: String(c.avisar_salida ?? '1') !== '0', antes: Math.min(num('llegar_antes', 10), 60),
    feriados: new Map(fer.map(x => [x.fecha, x.nombre])),
    seguimiento: String(c.seguimiento_tecnicos ?? '1') !== '0',
  }
}

const seTrabaja = (cfg, dias, f) => dias.has(diaSemana(f)) && !cfg.feriados.has(f)

// ¿Estamos en horario de trabajo? (para la posición de los técnicos)
export function enHorario(cfg, { fecha, min } = ahora()) {
  const d = diaSemana(fecha)
  if (!cfg.laborales.has(d) && !cfg.relevamiento.has(d)) return false
  return min >= cfg.franjas['mañana'][0] - 30 && min <= cfg.franjas.tarde[1] + 30
}

// El técnico que administración le asignó a mano al cliente de esa casa. Va
// aunque no sea su zona o su rubro: lo decidió administración.
async function tecnicoFijo(propiedadId, para) {
  if (!propiedadId) return null
  const [[t]] = await pool.query(
    `SELECT u.id AS tecnico_id, u.nombre, u.zona_base_id, c.tecnico_solo AS solo FROM propiedades p JOIN clientes c ON c.id = p.cliente_id JOIN users u ON u.id = c.tecnico_id
     WHERE p.id = ? AND u.activo = 1 AND u.rol IN (?)`, [propiedadId, para === 'trabajo' ? ['tecnico'] : ['tecnico', 'relevador']])
  return t ? { ...t, fijo: true } : null
}
// Los favoritos del cliente van primero si pueden, y el que le dejó una mala
// impresión (1 o 2 estrellas la última vez) queda para el final.
async function conGustos(tecs, propiedadId, prefiereId) {
  if (!propiedadId || !tecs.length) return tecs
  const [fav] = await pool.query(`SELECT f.tecnico_id FROM propiedades p JOIN clientes_favoritos f ON f.cliente_id = p.cliente_id WHERE p.id = ?`, [propiedadId])
  const [mal] = await pool.query(
    `SELECT c.tecnico_id FROM propiedades p JOIN calificaciones c ON c.cliente_id = p.cliente_id
     WHERE p.id = ? AND c.puntaje <= 2 AND NOT EXISTS (SELECT 1 FROM calificaciones d WHERE d.cliente_id = c.cliente_id AND d.tecnico_id = c.tecnico_id AND d.puntaje IS NOT NULL AND d.id > c.id)`, [propiedadId])
  const f = new Set(fav.map(x => x.tecnico_id)), m = new Set(mal.map(x => x.tecnico_id))
  return tecs.map(t => ({ ...t, favorito: f.has(t.tecnico_id), sigue: t.tecnico_id === prefiereId, evitar: m.has(t.tecnico_id) && !f.has(t.tecnico_id) }))
}
async function quienesVan(op) { return conGustos(await quienesPueden(op), op.propiedadId, op.prefiereId) }
async function quienesPueden(op) {
  const tecs = await candidatos(op)
  if (op.soloId) return tecs
  const f = await tecnicoFijo(op.propiedadId, op.para)
  if (!f) return tecs
  const puede = !fuera(op.excluirId).includes(f.tecnico_id)
  if (f.solo) return puede ? [f] : []
  return [...(puede ? [f] : []), ...tecs.filter(t => t.tecnico_id !== f.tecnico_id)]
}

const fuera = (x) => [x].flat().filter(Boolean)      // uno o varios que no van

// Quiénes pueden: de la zona, habilitados para relevar o ejecutar, y del rubro
export async function candidatos({ zonaId, tipoTrabajoId = null, para = 'visita', excluirId = null, soloId = null }) {
  if (soloId) {
    const [r] = await pool.query(`SELECT id AS tecnico_id, nombre, zona_base_id FROM users WHERE id = ? AND activo = 1 AND rol IN (?)`, [soloId, para === 'trabajo' ? ['tecnico'] : ['tecnico', 'relevador']])
    return r
  }
  const esp = filtroEspecialidad(tipoTrabajoId)
  const quienes = para === 'trabajo'
    ? "u.rol = 'tecnico' AND u.recibe_clientes = 1"
    : "u.rol IN ('tecnico', 'relevador') AND u.hace_relevamientos = 1"
  const [r] = await pool.query(
    `SELECT DISTINCT tz.tecnico_id, u.nombre, u.zona_base_id FROM tecnico_zonas tz JOIN users u ON u.id = tz.tecnico_id
     WHERE tz.zona_id = ? AND u.activo = 1 AND ${quienes}${esp.sql}
       AND NOT EXISTS (SELECT 1 FROM equipos_miembros em JOIN equipos_fijos ef ON ef.id = em.equipo_id WHERE em.user_id = u.id AND ef.activo = 1${para === 'trabajo' ? '' : ' AND ef.en_visitas = 1'})${fuera(excluirId).length ? ' AND tz.tecnico_id NOT IN (?)' : ''}`,
    [zonaId, ...esp.params, ...(fuera(excluirId).length ? [fuera(excluirId)] : [])])
  return r
}

// Todo lo que ocupa a esos técnicos en el rango, de una sola vez
async function cargarOcupacion(cfg, tecnicos, desde, hasta) {
  const ids = tecnicos.map(t => t.tecnico_id)
  const o = { cfg, zonas: await cargarZonas(), bloques: new Map(), cerrado: new Set(), meli: null, bases: new Map() }
  tecnicos.forEach(t => { if (t.zona_base_id) o.bases.set(t.tecnico_id, lugar(o.zonas, { zonaId: t.zona_base_id })) })
  if (!ids.length) return o
  const [b] = await pool.query(
    `SELECT b.tecnico_id, DATE_FORMAT(b.fecha, '%Y-%m-%d') AS fecha, b.desde, b.hasta, p.id AS propiedadId, p.lat, p.lng, p.zona_id AS zonaId
     FROM agenda_bloques b
     LEFT JOIN visitas_tecnicas v ON b.tipo = 'visita' AND v.id = b.ref_id
     LEFT JOIN trabajos_cliente t ON b.tipo = 'trabajo' AND t.id = b.ref_id
     LEFT JOIN propiedades p ON p.id = COALESCE(v.propiedad_id, t.propiedad_id)
     WHERE b.tecnico_id IN (?) AND b.fecha BETWEEN ? AND ? ORDER BY b.desde`, [ids, desde, hasta])
  for (const x of b) {
    const k = `${x.tecnico_id}|${x.fecha}`
    if (!o.bloques.has(k)) o.bloques.set(k, [])
    o.bloques.get(k).push({ desde: x.desde, hasta: x.hasta, lugar: lugar(o.zonas, x) })
  }
  // Ausencias aprobadas (dejan la franja en 0 horas)
  const [d] = await pool.query(
    `SELECT tecnico_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, franja FROM disponibilidad_tecnicos
     WHERE tecnico_id IN (?) AND fecha BETWEEN ? AND ? AND (horas_disponibles <= 0 OR bloqueado_ml = 1)`, [ids, desde, hasta])
  d.forEach(x => o.cerrado.add(`${x.tecnico_id}|${x.fecha}|${x.franja}`))
  o.meli = await cargarMeli(ids)
  return o
}

/** Días de Mercado Libre: la rotación fija, los días extra y los que se movieron */
export async function cargarMeli(ids) {
  const o = { puntual: new Set(), bucle: new Set(), movidos: new Map(), llegan: new Map() }
  o.esFijo = (tec, f) => { const [y, m, d] = f.split('-').map(Number); return o.bucle.has(`${tec}|${getSemanaCiclo(y, m - 1, d)}|${diaSemana(f)}`) }
  if (!ids.length) return o
  const [m] = await pool.query(
    `SELECT tecnico_id, es_bucle, semana_del_mes AS sem, dia_semana AS dia, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha
     FROM schedule_mercadolibre WHERE activo = 1 AND tecnico_id IN (?)`, [ids])
  m.forEach(x => (x.es_bucle ? o.bucle.add(`${x.tecnico_id}|${x.sem}|${x.dia}`) : o.puntual.add(`${x.tecnico_id}|${x.fecha}`)))
  const [mv] = await pool.query(`SELECT tecnico_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, DATE_FORMAT(nueva_fecha, '%Y-%m-%d') AS nueva FROM meli_movidos WHERE tecnico_id IN (?)`, [ids])
  for (const x of mv) {
    if (!o.esFijo(x.tecnico_id, x.fecha)) continue       // ese ya no es su día: el cambio no corre
    o.movidos.set(`${x.tecnico_id}|${x.fecha}`, x.nueva)
    if (x.nueva) o.llegan.set(`${x.tecnico_id}|${x.nueva}`, x.fecha)
  }
  return o
}
/** null si no va · { extra, fijo: el día de la rotación al que corresponde } */
export function diaMeli(o, tec, f) {
  const k = `${tec}|${f}`, extra = o.puntual.has(k), fijo = o.esFijo(tec, f) && !o.movidos.has(k) ? f : o.llegan.get(k) || null
  return extra || fijo ? { extra, fijo } : null
}
const vaAMeli = (o, tec, fecha) => !!(o.meli && diaMeli(o.meli, tec, fecha))

// Trabajos ya dados que quedarían encimados con esos días de Mercado Libre
export async function choquesConMeli(tecnicoId, vaEseDia) {
  const [r] = await pool.query(
    `SELECT DISTINCT DATE_FORMAT(b.fecha, '%Y-%m-%d') AS fecha, b.desde, COALESCE(t.titulo, 'Visita técnica') AS titulo
     FROM agenda_bloques b LEFT JOIN trabajos_cliente t ON b.tipo = 'trabajo' AND t.id = b.ref_id
     WHERE b.tecnico_id = ? AND b.fecha >= ? ORDER BY b.fecha, b.desde`, [tecnicoId, ahora().fecha])
  return r.filter(x => vaEseDia(x.fecha)).map(x => ({ fecha: x.fecha, hora: aHora(x.desde), titulo: x.titulo }))
}

const delDia = (o, tec, fecha) => o.bloques.get(`${tec}|${fecha}`) || []

// Tiempo entre dos cosas del día. El mediodía es descanso: para viajar se
// puede usar como mucho media hora.
function hueco(cfg, x, y) {
  const m = cfg.franjas['mañana'][1], t = cfg.franjas.tarde[0]
  return x <= m && y >= t ? y - x - Math.max(t - m - 30, 0) : y - x
}
const cruzaMediodia = (cfg, x, y) => x <= cfg.franjas['mañana'][1] && y >= cfg.franjas.tarde[0]

// Minutos de trabajo de un día: lo que lleva cada cosa más los viajes
export function jornada(cfg, bloques) {
  const l = [...bloques].sort((x, y) => x.desde - y.desde)
  return l.reduce((s, b, i) => {
    const ant = l[i - 1]
    const viaje = ant && !cruzaMediodia(cfg, ant.hasta, b.desde) ? minutosViaje(cfg, ant.lugar, b.lugar, ant.hasta) : 0
    return s + b.hasta - b.desde + viaje
  }, 0)
}

// ¿Entra ese tramo ese día? Sin encimar, llegando a tiempo y sin pasar el
// máximo de horas. Devuelve null si entra, o el motivo.
function noEntra(o, tec, fecha, franja, desde, hasta, donde, previos = []) {
  const { cfg } = o
  if (o.cerrado.has(`${tec}|${fecha}|${franja}`)) return 'está de licencia'
  const hay = delDia(o, tec, fecha)
  if (hay.some(b => desde < b.hasta && hasta > b.desde)) return 'ya tiene algo en ese horario'
  const ant = hay.filter(b => b.hasta <= desde).at(-1), sig = hay.find(b => b.desde >= hasta)
  if (ant) { const v = minutosViaje(cfg, ant.lugar, donde, ant.hasta); if (hueco(cfg, ant.hasta, desde) < v) return `no llega a tiempo: sale de otro lugar a las ${aHora(ant.hasta)} y tiene unos ${v} min de viaje` }
  if (sig) { const v = minutosViaje(cfg, donde, sig.lugar, hasta); if (hueco(cfg, hasta, sig.desde) < v) return `no llegaría a tiempo a lo que tiene a las ${aHora(sig.desde)} (unos ${v} min de viaje)` }
  if (jornada(cfg, [...hay, ...previos, { desde, hasta, lugar: donde }]) > cfg.maxDia) return `pasaría las ${String(cfg.maxDia / 60).replace('.', ',')} horas de trabajo ese día`
  return null
}

// Bloques que ocuparía arrancar ese día a esa hora, o null si no entra
function encajar(o, tec, fecha, franja, inicio, dur, dias, donde) {
  const { franjas, maxDia } = o.cfg
  if (vaAMeli(o, tec, fecha)) return null
  const [a, b] = franjas[franja]
  if (inicio < a || inicio >= b) return null
  if (dur >= o.cfg.largo && inicio > a + o.cfg.largoTope) return null     // instalaciones: temprano a la mañana o temprano a la tarde
  const maxFranja = Math.min(maxDia, Math.max(...FRANJAS.map(f => franjas[f][1] - franjas[f][0])))
  if (inicio + dur <= b && dur <= maxDia) return noEntra(o, tec, fecha, franja, inicio, inicio + dur, donde) ? null : [{ fecha, desde: inicio, hasta: inicio + dur }]
  if (dur <= maxFranja || inicio !== a) return null       // entra en otra franja u hora: no se parte

  const seg = []
  let resta = dur
  for (let i = 0, f = fecha; i < 45 && resta > 0; i++, f = sumarDias(f, 1)) {
    if (i > 0 && (!seTrabaja(o.cfg, dias, f) || vaAMeli(o, tec, f))) continue
    const hoy = []
    let r = resta, tope = maxDia - jornada(o.cfg, delDia(o, tec, f)), mal = false
    for (const fr of FRANJAS) {
      if (i === 0 && fr === 'mañana' && franja === 'tarde') continue
      if (r <= 0 || tope <= 0) break
      const [x, y] = franjas[fr], fin = Math.min(y, x + r, x + tope)
      if (noEntra(o, tec, f, fr, x, fin, donde, hoy.map(h => ({ ...h, lugar: donde })))) { mal = true; break }
      hoy.push({ fecha: f, desde: x, hasta: fin }); r -= fin - x; tope -= fin - x
    }
    if (mal || !hoy.length) { if (i === 0) return null; continue }   // ese día no puede: sigue el próximo libre
    seg.push(...hoy); resta = r
  }
  return resta > 0 ? null : seg
}

// Por qué no puede (para explicárselo a administración)
function motivoDe(o, tec, fecha, franja, inicio, dur, donde) {
  if (vaAMeli(o, tec, fecha)) return 'ese día va a Mercado Libre'
  const [a, b] = o.cfg.franjas[franja]
  if (inicio < a || inicio >= b) return 'está fuera del horario de trabajo'
  if (dur >= o.cfg.largo && inicio > a + o.cfg.largoTope) return `no puede arrancar tan tarde: los trabajos largos empiezan a más tardar a las ${aHora(a + o.cfg.largoTope)}`
  const m = noEntra(o, tec, fecha, franja, inicio, Math.min(inicio + dur, b), donde)
  return m || (inicio + dur > b ? 'no alcanza el tiempo en esa franja' : 'no está libre en ese horario')
}

// Qué tan conveniente es mandar a ese técnico (menos es mejor)
function conveniencia(o, tec, seg, donde) {
  const { cfg } = o, { fecha, desde } = seg[0], fin = seg.filter(x => x.fecha === fecha).at(-1).hasta
  const hay = delDia(o, tec, fecha), base = o.bases.get(tec)
  const ant = hay.filter(b => b.hasta <= desde).at(-1), sig = hay.find(b => b.desde >= fin)
  const misma = (x) => x && ((x.zona && x.zona === donde.zona) || (x.localidad && x.localidad === donde.localidad))
  // 0: vive en esa zona · 1: vive en esa ciudad, o ya anda por ahí ese día · 2: viene de otro lado
  const nivel = base?.zona && base.zona === donde.zona ? 0 : misma(base) || hay.some(b => misma(b.lugar)) || !base ? 1 : 2
  const desde0 = ant?.lugar || base
  const desvio = (desde0 ? minutosViaje(cfg, desde0, donde, ant?.hasta ?? desde - 30) : 0) + (sig ? minutosViaje(cfg, donde, sig.lugar, fin) : 0) - (ant && sig ? minutosViaje(cfg, ant.lugar, sig.lugar, ant.hasta) : 0)
  // Pegado a otra cosa cercana: no deja huecos ni hace viajar de más
  const pegado = [ant && [ant, ant.hasta, desde, ant.hasta], sig && [sig, fin, sig.desde, fin]].filter(Boolean)
    .some(([b, x, y, sale]) => { const v = minutosViaje(cfg, b.lugar, donde, sale); return v <= 25 && hueco(cfg, x, y) - v < 45 })
  return { nivel, desvio: Math.round(desvio / 10), carga: jornada(cfg, hay), pegado }
}
const mejorPrimero = (x, y) => (y.fijo ? 1 : 0) - (x.fijo ? 1 : 0) || (x.evitar ? 1 : 0) - (y.evitar ? 1 : 0) || (y.favorito ? 1 : 0) - (x.favorito ? 1 : 0) || (y.sigue ? 1 : 0) - (x.sigue ? 1 : 0) || x.nivel - y.nivel || x.desvio - y.desvio || x.carga - y.carga || x.tecnico_id - y.tecnico_id

/**
 * Turnos libres entre dos fechas: [{ fecha, franja, disponible, horas: ['08:00', ...], recomendadas }]
 * recomendadas = un técnico ya anda cerca a esa hora: menos viaje y más puntual.
 */
export async function turnosLibres({ zonaId, propiedadId, soloId = null, desde, hasta, dur, tipoTrabajoId, para, esCliente, antMin }) {
  const cfg = await configAgenda()
  const hoy = ahora()
  let ini = desde < hoy.fecha ? hoy.fecha : desde, fin = hasta
  if (esCliente) {
    const min = sumarDias(hoy.fecha, antMin ?? cfg.antMin), max = sumarDias(hoy.fecha, cfg.antMax)
    if (ini < min) ini = min
    if (fin > max) fin = max
  }
  if (fin > sumarDias(ini, 92)) fin = sumarDias(ini, 92)
  const tecs = await quienesVan({ zonaId, propiedadId, tipoTrabajoId, para, soloId })
  if (!tecs.length || ini > fin) return []
  const dias = para === 'trabajo' ? cfg.laborales : cfg.relevamiento
  const o = await cargarOcupacion(cfg, tecs, ini, sumarDias(fin, 45))
  const donde = await lugarDe(o.zonas, propiedadId, zonaId)
  const res = [], hayFav = tecs.some(t => t.favorito)
  for (let f = ini; f <= fin; f = sumarDias(f, 1)) {
    if (!seTrabaja(cfg, dias, f)) continue
    for (const franja of FRANJAS) {
      const [a, b] = cfg.franjas[franja]
      const horas = [], recomendadas = [], favoritas = []
      for (let m = a; m < b; m += PASO) {
        if (f === hoy.fecha && m <= hoy.min) continue
        let hay = false, cerca = false, fav = false
        for (const t of tecs) {
          const seg = encajar(o, t.tecnico_id, f, franja, m, dur, dias, donde)
          if (!seg) continue
          hay = true
          if (t.favorito) fav = true
          if (!cerca && cfg.viajes && delDia(o, t.tecnico_id, f).length && conveniencia(o, t.tecnico_id, seg, donde).pegado) cerca = true
          if (cerca && (fav || !hayFav)) break
        }
        if (hay) horas.push(aHora(m))
        if (cerca) recomendadas.push(aHora(m))
        if (fav) favoritas.push(aHora(m))
      }
      if (horas.length) res.push({ fecha: f, franja, disponible: true, horas, recomendadas, favoritas })
    }
  }
  return res
}

// El primer turno libre desde esa fecha y hora: { fecha, franja, hora } o null
export async function proximoTurno(op, desde, hora) {
  const libres = await turnosLibres({ ...op, desde, hasta: sumarDias(desde, 60) })
  for (const x of libres) {
    const h = x.horas.find(y => x.fecha > desde || !hora || y >= hora)
    if (h) return { fecha: x.fecha, franja: x.franja, hora: h }
  }
  return null
}
export const fechaTexto = (f) => new Intl.DateTimeFormat('es-AR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${f}T00:00:00Z`))

/**
 * Elige técnico y hora, y lo deja reservado. Todo bajo un candado para que dos
 * clientes no se queden con el mismo turno. `guardar(eleccion)` escribe la
 * visita o el turno y devuelve el ref_id del bloque.
 * eleccion: { tecnico_id, nombre, hora, segmentos } o null si no hay lugar
 * (con soloId, op.motivo queda con la explicación).
 */
export async function reservar(op, guardar) {
  const { zonaId, propiedadId, fecha, franja, hora, dur, tipoTrabajoId, para, excluirId, soloId, prefiereId, forzar, tipo } = op
  const con = await pool.getConnection()
  try {
    const [[l]] = await con.query(`SELECT GET_LOCK('pisox_agenda', 15) AS ok`)
    if (l?.ok !== 1) throw Object.assign(new Error('La agenda está ocupada, probá de nuevo'), { status: 503 })
    const cfg = await configAgenda()
    const dias = para === 'trabajo' ? cfg.laborales : cfg.relevamiento
    let elegido = null
    if (FRANJAS.includes(franja) && (seTrabaja(cfg, dias, fecha) || soloId)) {
      const tecs = await quienesVan({ zonaId, propiedadId, tipoTrabajoId, para, excluirId, soloId, prefiereId })
      const o = await cargarOcupacion(cfg, tecs, fecha, sumarDias(fecha, 45))
      const donde = await lugarDe(o.zonas, propiedadId, zonaId)
      const [a, b] = cfg.franjas[franja]
      const pedida = aMin(hora)
      const horas = pedida != null ? [pedida] : Array.from({ length: Math.ceil((b - a) / PASO) }, (_, i) => a + i * PASO)
      const hoy = ahora()
      for (const m of horas) {
        if (!soloId && fecha === hoy.fecha && m <= hoy.min) continue
        const pueden = tecs
          .map(t => ({ ...t, segmentos: encajar(o, t.tecnico_id, fecha, franja, m, dur, dias, donde) }))
          .filter(t => t.segmentos)
          .map(t => ({ ...t, ...conveniencia(o, t.tecnico_id, t.segmentos, donde) }))
          .sort(mejorPrimero)
        if (pueden[0]) { elegido = { ...pueden[0], hora: aHora(m) }; break }
      }
      if (!elegido && soloId && tecs[0]) op.motivo = motivoDe(o, tecs[0].tecnico_id, fecha, franja, pedida ?? a, dur, donde)
      // Administración puede asignarlo igual aunque se encime
      if (!elegido && forzar && soloId && tecs[0]) {
        const m = pedida ?? a
        elegido = { ...tecs[0], hora: aHora(m), segmentos: [{ fecha, desde: m, hasta: Math.min(m + dur, 1439) }] }
      }
    }
    const refId = await guardar(elegido)
    if (elegido && refId) {
      await pool.query(`INSERT INTO agenda_bloques (tecnico_id, fecha, desde, hasta, tipo, ref_id) VALUES ?`,
        [elegido.segmentos.map(s => [elegido.tecnico_id, s.fecha, s.desde, s.hasta, tipo, refId])])
    }
    return elegido
  } finally {
    await con.query(`SELECT RELEASE_LOCK('pisox_agenda')`).catch(() => {})
    con.release()
  }
}

// Libera lo que ocupaba una visita o un trabajo (cancelado, reprogramado...)
export const liberar = (tipo, refId) => pool.query(`DELETE FROM agenda_bloques WHERE tipo = ? AND ref_id = ?`, [tipo, refId])

// Se terminó: lo que quedaba reservado de más vuelve a estar libre
export async function cerrar(tipo, refId) {
  const { fecha, min } = ahora()
  await pool.query(`DELETE FROM agenda_bloques WHERE tipo = ? AND ref_id = ? AND (fecha > ? OR (fecha = ? AND desde >= ?))`, [tipo, refId, fecha, fecha, min])
  await pool.query(`UPDATE agenda_bloques SET hasta = ? WHERE tipo = ? AND ref_id = ? AND fecha = ? AND desde < ? AND hasta > ?`, [min, tipo, refId, fecha, min, min])
}

/**
 * La agenda armada, día por día y técnico por técnico, con los viajes y las
 * horas de cada uno. soloId: la de un solo técnico (la suya).
 */
export async function agendaEquipo({ desde, dias = 7, soloId = null }) {
  const cfg = await configAgenda(), hasta = sumarDias(desde, dias - 1)
  const [tecs] = await pool.query(
    `SELECT u.id AS tecnico_id, u.nombre, u.rol, u.zona_base_id, z.nombre AS zona_base FROM users u LEFT JOIN zonas z ON z.id = u.zona_base_id
     WHERE u.activo = 1 AND (u.rol IN ('tecnico', 'relevador') OR u.id IN (SELECT ab.tecnico_id FROM agenda_bloques ab WHERE ab.fecha BETWEEN ? AND ?))${soloId ? ' AND u.id = ?' : ''} ORDER BY u.nombre`, [desde, hasta, ...(soloId ? [soloId] : [])])
  const o = await cargarOcupacion(cfg, tecs, desde, hasta)
  const [items] = tecs.length ? await pool.query(
    `SELECT b.tecnico_id, DATE_FORMAT(b.fecha, '%Y-%m-%d') AS fecha, b.desde, b.hasta, b.tipo, b.ref_id, p.id AS propiedadId, p.nombre AS lugar, p.direccion, p.lat, p.lng, p.zona_id AS zonaId, z.nombre AS zona,
            COALESCE(t.titulo, tt.nombre, 'Visita técnica') AS titulo, COALESCE(v.estado, t.estado) AS estado, COALESCE(tt.icono, ti.icono) AS icono, COALESCE(cf.nombre, u.nombre) AS cliente,
            ue.nombre AS encargado, COALESCE(v.tecnico_asignado_id, t.tecnico_id) AS encargado_id,
            (SELECT GROUP_CONCAT(ua.nombre ORDER BY ua.nombre SEPARATOR ', ') FROM equipo_trabajo ea JOIN users ua ON ua.id = ea.user_id WHERE ea.tipo = b.tipo AND ea.ref_id = b.ref_id AND ea.acompana = 1) AS acompanan
     FROM agenda_bloques b
     LEFT JOIN visitas_tecnicas v ON b.tipo = 'visita' AND v.id = b.ref_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
     LEFT JOIN trabajos_cliente t ON b.tipo = 'trabajo' AND t.id = b.ref_id LEFT JOIN tipos_trabajo ti ON ti.id = t.tipo_trabajo_id
     JOIN propiedades p ON p.id = COALESCE(v.propiedad_id, t.propiedad_id) JOIN clientes c ON c.id = p.cliente_id JOIN users u ON u.id = c.user_id
     LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id LEFT JOIN zonas z ON z.id = p.zona_id LEFT JOIN users ue ON ue.id = COALESCE(v.tecnico_asignado_id, t.tecnico_id)
     WHERE b.tecnico_id IN (?) AND b.fecha BETWEEN ? AND ? ORDER BY b.fecha, b.desde`, [tecs.map(t => t.tecnico_id), desde, hasta]) : [[]]
  const fechas = Array.from({ length: dias }, (_, i) => sumarDias(desde, i))
  return {
    max_min: cfg.maxDia, franjas: cfg.franjas,
    dias: fechas.map(f => ({ fecha: f, feriado: cfg.feriados.get(f) || null, laboral: seTrabaja(cfg, cfg.laborales, f) || seTrabaja(cfg, cfg.relevamiento, f) })),
    tecnicos: tecs.map(t => ({
      id: t.tecnico_id, nombre: t.nombre, rol: t.rol, zona_base: t.zona_base,
      dias: Object.fromEntries(fechas.map(f => {
        const suyos = items.filter(x => x.tecnico_id === t.tecnico_id && x.fecha === f).map(x => ({ ...x, donde: lugar(o.zonas, x) }))
        let viaje = 0
        const lista = suyos.map((x, i) => {
          const a = suyos[i - 1], v = a ? minutosViaje(cfg, a.donde, x.donde, a.hasta) : 0
          viaje += v
          return { tipo: x.tipo, ref_id: x.ref_id, desde: aHora(x.desde), hasta: aHora(x.hasta), min: x.hasta - x.desde, titulo: x.titulo, cliente: x.cliente, lugar: x.lugar, direccion: x.direccion, zona: x.zona, estado: x.estado, icono: x.icono,
            acompanan: x.acompanan, va_con: x.encargado_id && x.encargado_id !== t.tecnico_id ? x.encargado : null,
            viaje_min: v, encimado: !!a && a.hasta > x.desde, justo: !!a && a.hasta <= x.desde && hueco(cfg, a.hasta, x.desde) < v }
        })
        return [f, { min: jornada(cfg, suyos.map(x => ({ desde: x.desde, hasta: x.hasta, lugar: x.donde }))), viaje_min: viaje, meli: vaAMeli(o, t.tecnico_id, f),
          licencia: FRANJAS.filter(x => o.cerrado.has(`${t.tecnico_id}|${f}|${x}`)), items: lista }]
      })),
    })),
  }
}

// Anticipación propia de algunos clientes (profesionales); null = la general
export async function anticipacionDe(userId) {
  const [[c]] = await pool.query(`SELECT anticipacion_min AS n FROM clientes WHERE user_id = ?`, [userId])
  return c?.n ?? null
}

// ¿Puede el cliente pedir esa fecha? Devuelve el motivo si no.
export async function fechaNoPermitida(fecha, userId) {
  if (!esFecha(fecha)) return 'Fecha inválida'
  const cfg = await configAgenda(), hoy = ahora().fecha
  const min = (userId ? await anticipacionDe(userId) : null) ?? cfg.antMin
  if (cfg.feriados.has(fecha)) return `Ese día no trabajamos (${cfg.feriados.get(fecha)})`
  if (fecha < sumarDias(hoy, min)) return min ? `Hay que pedirlo con al menos ${min} día(s) de anticipación` : 'Esa fecha ya pasó'
  if (fecha > sumarDias(hoy, cfg.antMax)) return `Se puede pedir hasta ${cfg.antMax} días para adelante`
  return null
}
