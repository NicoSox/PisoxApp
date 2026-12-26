// src/utils/geo.js — mapa de cobertura y distancias (dic 2026)
import pool from './db.js'

const rad = (g) => (g * Math.PI) / 180

export function coordenada(lat, lng) {
  if (lat === null || lng === null || lat === undefined || lng === undefined || lat === '' || lng === '') return null
  const a = Number(lat), b = Number(lng)
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180 || (a === 0 && b === 0)) return null
  return { lat: a, lng: b }
}

export function distanciaM(p, q) {
  const dLat = rad(q.lat - p.lat), dLng = rad(q.lng - p.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(p.lat)) * Math.cos(rad(q.lat)) * Math.sin(dLng / 2) ** 2
  return Math.round(2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h))))
}

// { tipo:'circulo', lat, lng, radio_m } o { tipo:'poligono', puntos:[[lat,lng],...] }
export function leerGeo(v) {
  if (!v) return null
  let g = v
  if (typeof v === 'string') { try { g = JSON.parse(v) } catch { return null } }
  if (g?.tipo === 'circulo') {
    const c = coordenada(g.lat, g.lng), r = Math.round(Number(g.radio_m))
    return c && r >= 100 && r <= 200000 ? { tipo: 'circulo', ...c, radio_m: r } : null
  }
  if (g?.tipo === 'poligono' && Array.isArray(g.puntos)) {
    const pts = g.puntos.slice(0, 200).map(p => coordenada(p?.[0], p?.[1]))
    return pts.length >= 3 && pts.every(Boolean) ? { tipo: 'poligono', puntos: pts.map(p => [p.lat, p.lng]) } : null
  }
  return null
}

export function dentro(geo, p) {
  if (!geo || !p) return false
  if (geo.tipo === 'circulo') return distanciaM(geo, p) <= geo.radio_m
  let si = false
  const pts = geo.puntos
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [yi, xi] = pts[i], [yj, xj] = pts[j]
    if ((yi > p.lat) !== (yj > p.lat) && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) si = !si
  }
  return si
}

// Zonas activas (y de ciudad y provincia activas), con su dibujo si lo tienen
export async function zonasActivas() {
  const [rows] = await pool.query(
    `SELECT z.id, z.nombre, z.geo, z.excluida, z.localidad_id, l.nombre AS localidad, p.nombre AS provincia
     FROM zonas z LEFT JOIN localidades l ON l.id = z.localidad_id LEFT JOIN provincias p ON p.id = l.provincia_id
     WHERE z.activo = 1 AND COALESCE(l.activo, 1) = 1 AND COALESCE(p.activo, 1) = 1`)
  return rows.map(z => ({ ...z, geo: leerGeo(z.geo) }))
}

// ¿Llegamos a ese punto? Si el punto no cae en ninguna zona dibujada pero hay
// zonas sin dibujar, no se puede asegurar: queda "sin_dibujar".
export async function zonaDelPunto(p, lista = null) {
  const zonas = lista || await zonasActivas()
  // Un barrio marcado "no vamos" le gana a la ciudad que lo contiene
  const excluida = zonas.find(z => z.excluida && dentro(z.geo, p)) || null
  const buenas = zonas.filter(z => !z.excluida)
  const zona = excluida ? null : (buenas.find(z => dentro(z.geo, p)) || null)
  return { zona, excluida: excluida?.nombre || null, hay_mapa: buenas.some(z => z.geo), sin_dibujar: buenas.filter(z => !z.geo).map(z => z.id) }
}
