// src/utils/osm.js
// ─────────────────────────────────────────────────────────────────────────────
// Límites reales de ciudades y barrios (dic 2026), gratis, desde OpenStreetMap:
//   · Nominatim → buscar una ciudad, barrio o dirección por nombre.
//   · Overpass  → todos los barrios que hay dentro de una ciudad.
// Son servicios de la comunidad con reglas: máximo 1 consulta por segundo para
// TODA la app, identificarse y guardar los resultados. Por eso pasan por acá
// (nunca desde los teléfonos), en fila y con memoria.
// Reglas: https://operations.osmfoundation.org/policies/nominatim/
// Hay que mostrar "© OpenStreetMap" donde se usan los datos.
// ─────────────────────────────────────────────────────────────────────────────
import { leerGeo, coordenada } from './geo.js'

const UA = `PisoxApp/1.0 (+${process.env.FRONTEND_URL || 'https://solucionespisox.com'})`
const NOMINATIM = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org'
const OVERPASS = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter'

const memoria = new Map()
const DURA = 7 * 24 * 3600 * 1000
let cola = Promise.resolve(), ultima = 0

// Una consulta por vez y separadas por más de un segundo
function pedir(clave, fn) {
  const m = memoria.get(clave)
  if (m && Date.now() - m.t < DURA) return Promise.resolve(m.v)
  const turno = cola.then(async () => {
    const falta = 1100 - (Date.now() - ultima)
    if (falta > 0) await new Promise(r => setTimeout(r, falta))
    ultima = Date.now()
    const v = await fn()
    if (memoria.size > 300) memoria.delete(memoria.keys().next().value)
    memoria.set(clave, { t: Date.now(), v })
    return v
  })
  cola = turno.catch(() => {})
  return turno
}

async function traer(url, opciones = {}, espera = 15000) {
  let r
  try {
    r = await fetch(url, { ...opciones, headers: { 'User-Agent': UA, 'Accept-Language': 'es', ...(opciones.headers || {}) }, signal: AbortSignal.timeout(espera) })
  } catch {
    throw Object.assign(new Error('El mapa no respondió. Probá en un ratito.'), { status: 502 })
  }
  if (!r.ok) throw Object.assign(new Error('El servicio de mapas está ocupado. Probá en un ratito.'), { status: 502 })
  return r.json()
}

// ── Simplificar un contorno (Douglas-Peucker) hasta que pese poco ────────────
function simplificar(pts, tol) {
  if (pts.length < 4) return pts
  const queda = new Uint8Array(pts.length); queda[0] = queda[pts.length - 1] = 1
  const pila = [[0, pts.length - 1]]
  while (pila.length) {
    const [i, j] = pila.pop()
    const [ay, ax] = pts[i], [by, bx] = pts[j], dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
    let peor = 0, k = -1
    for (let n = i + 1; n < j; n++) {
      const [py, px] = pts[n]
      const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0
      const d = Math.hypot(px - ax - t * dx, py - ay - t * dy)
      if (d > peor) { peor = d; k = n }
    }
    if (peor > tol) { queda[k] = 1; pila.push([i, k], [k, j]) }
  }
  return pts.filter((_, i) => queda[i])
}

const area = (p) => Math.abs(p.reduce((s, [y, x], i) => { const [y2, x2] = p[(i + 1) % p.length]; return s + x * y2 - x2 * y }, 0)) / 2

export function contorno(puntos) {
  let p = puntos.map(([a, b]) => [+Number(a).toFixed(6), +Number(b).toFixed(6)])
  if (p.length > 1 && p[0][0] === p.at(-1)[0] && p[0][1] === p.at(-1)[1]) p = p.slice(0, -1)
  // Se parte en dos mitades para que el primer y el último punto no coincidan
  for (let tol = 0.00002; p.length > 180; tol *= 1.7) p = simplificar(p, tol)
  return leerGeo({ tipo: 'poligono', puntos: p })
}

// Une los tramos sueltos del borde de una relación en anillos cerrados
export function unirTramos(tramos) {
  const igual = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7
  const quedan = tramos.filter(t => t.length > 1).map(t => [...t]), anillos = []
  while (quedan.length) {
    const a = quedan.shift()
    for (let sigue = true; sigue && !igual(a[0], a.at(-1));) {
      sigue = false
      for (let i = 0; i < quedan.length; i++) {
        const t = quedan[i]
        if (igual(a.at(-1), t[0])) a.push(...t.slice(1))
        else if (igual(a.at(-1), t.at(-1))) a.push(...t.reverse().slice(1))
        else continue
        quedan.splice(i, 1); sigue = true; break
      }
    }
    if (a.length > 3 && igual(a[0], a.at(-1))) anillos.push(a)
  }
  return anillos.sort((x, y) => area(y) - area(x))
}

function deGeoJSON(g) {
  if (!g) return null
  const anillos = g.type === 'Polygon' ? [g.coordinates[0]] : g.type === 'MultiPolygon' ? g.coordinates.map(p => p[0]) : []
  if (!anillos.length) return null
  return contorno(anillos.map(a => a.map(([x, y]) => [y, x])).sort((a, b) => area(b) - area(a))[0])
}

export async function buscarLugares(q) {
  const texto = String(q || '').trim().slice(0, 120)
  return pedir(`b:${texto.toLowerCase()}`, async () => {
    const p = new URLSearchParams({ q: texto, format: 'jsonv2', polygon_geojson: '1', polygon_threshold: '0.0001', limit: '8', countrycodes: 'ar', addressdetails: '1' })
    const r = await traer(`${NOMINATIM}/search?${p}`)
    return (Array.isArray(r) ? r : []).map(x => ({
      osm: x.osm_type && x.osm_id ? `${x.osm_type}/${x.osm_id}` : null,
      nombre: x.name || String(x.display_name || '').split(',')[0],
      detalle: x.display_name, clase: x.addresstype || x.type,
      ciudad: x.address?.city || x.address?.town || x.address?.village || x.address?.municipality || null,
      provincia: x.address?.state || null,
      lat: Number(x.lat), lng: Number(x.lon), geo: deGeoJSON(x.geojson),
    }))
  })
}

export async function barriosDe(osm) {
  const m = /^(relation|way|node)\/(\d{1,15})$/.exec(String(osm || ''))
  if (!m) throw Object.assign(new Error('Ciudad inválida'), { status: 400 })
  const [, tipo, id] = m
  return pedir(`c:${osm}`, async () => {
    const cab = tipo === 'node' ? `node(${id})->.n;` : `area(${tipo === 'relation' ? 3600000000 + Number(id) : 2400000000 + Number(id)})->.a;`
    const d = tipo === 'node' ? '(around.n:6000)' : '(area.a)'
    const q = `[out:json][timeout:50];${cab}(
      nwr["place"~"^(neighbourhood|suburb|quarter)$"]["name"]${d};
      wr["landuse"="residential"]["name"]${d};
      relation["boundary"="administrative"]["admin_level"~"^(9|10)$"]["name"]${d};
    );out geom 1500;`
    const r = await traer(OVERPASS, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ data: q }).toString() }, 55000)
    const porNombre = new Map()
    for (const e of r.elements || []) {
      let geo = null, c = coordenada(e.lat, e.lon)
      if (e.type === 'way' && e.geometry) {
        const p = e.geometry.filter(Boolean).map(g => [g.lat, g.lon])
        if (p.length > 3) geo = contorno(p)
      } else if (e.type === 'relation') {
        const anillo = unirTramos((e.members || []).filter(x => x.type === 'way' && x.role !== 'inner' && x.geometry).map(x => x.geometry.filter(Boolean).map(g => [g.lat, g.lon])))[0]
        if (anillo) geo = contorno(anillo)
      }
      if (geo) {
        const n = geo.puntos.length
        c = { lat: geo.puntos.reduce((s, p) => s + p[0], 0) / n, lng: geo.puntos.reduce((s, p) => s + p[1], 0) / n }
      }
      if (!c) continue
      const nombre = String(e.tags?.name || '').trim(), k = nombre.toLowerCase(), ya = porNombre.get(k)
      if (!nombre || (ya && (ya.geo || !geo))) continue      // el que tiene contorno le gana al punto
      porNombre.set(k, { nombre, ...c, geo })
    }
    return [...porNombre.values()].sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'))
  })
}
