// src/utils/viajes.js
// ─────────────────────────────────────────────────────────────────────────────
// Cuánto se tarda en ir de una casa a otra (dic 2026). Es una ESTIMACIÓN, sin
// costo: distancia en línea recta llevada a calles, velocidad de ciudad, más
// demora en las horas pico y un margen para estacionar. Todo se ajusta desde
// Configuración. El tránsito en vivo es un servicio pago: no se usa.
// ─────────────────────────────────────────────────────────────────────────────
import pool from './db.js'
import { coordenada, distanciaM, leerGeo } from './geo.js'

const CALLES = 1.35              // las calles dan más vuelta que la línea recta
const KM_CIUDAD = 10             // pasada esta distancia se supone que hay ruta
const KMH_RUTA = 55

function centro(geo) {
  if (!geo) return null
  if (geo.tipo === 'circulo') return { lat: geo.lat, lng: geo.lng }
  const n = geo.puntos.length
  return { lat: geo.puntos.reduce((s, p) => s + p[0], 0) / n, lng: geo.puntos.reduce((s, p) => s + p[1], 0) / n }
}

// { [zona_id]: { zona, localidad, punto } }
export async function cargarZonas() {
  const [rows] = await pool.query(`SELECT id, localidad_id, geo FROM zonas`)
  return new Map(rows.map(z => [z.id, { zona: z.id, localidad: z.localidad_id || null, punto: centro(leerGeo(z.geo)) }]))
}

// Un lugar: la casa si está ubicada; si no, el centro de su zona (aproximado)
export function lugar(zonas, { propiedadId = null, lat, lng, zonaId = null }) {
  const p = coordenada(lat, lng), z = zonas.get(Number(zonaId))
  return { propiedad: propiedadId || null, zona: Number(zonaId) || null, localidad: z?.localidad || null, punto: p || z?.punto || null, exacto: !!p }
}
export async function lugarDe(zonas, propiedadId, zonaId) {
  if (propiedadId) {
    const [[p]] = await pool.query(`SELECT id, lat, lng, zona_id FROM propiedades WHERE id = ?`, [propiedadId])
    if (p) return lugar(zonas, { propiedadId: p.id, lat: p.lat, lng: p.lng, zonaId: p.zona_id || zonaId })
  }
  return lugar(zonas, { zonaId })
}

// Minutos de viaje saliendo a esa hora (minuto del día), redondeado a 5
export function minutosViaje(cfg, a, b, sale) {
  if (!cfg.viajes || !a || !b || (a.propiedad && a.propiedad === b.propiedad)) return 0
  let min
  if (a.punto && b.punto) {
    let km = distanciaM(a.punto, b.punto) * CALLES / 1000
    if (!a.exacto || !b.exacto) km = Math.max(km, a.zona === b.zona ? 2.5 : 4)      // no se sabe bien dónde es
    min = Math.min(km, KM_CIUDAD) / cfg.kmh * 60 + Math.max(km - KM_CIUDAD, 0) / KMH_RUTA * 60
  } else min = a.zona && a.zona === b.zona ? 10 : a.localidad && a.localidad === b.localidad ? 20 : 30
  if (cfg.picos.some(([x, y]) => sale >= x && sale < y)) min *= 1 + cfg.pico / 100
  return Math.ceil((min + cfg.margen) / 5) * 5
}
