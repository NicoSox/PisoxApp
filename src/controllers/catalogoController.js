// src/controllers/catalogoController.js
// Zonas, tipos de trabajo, subtipos, provincias, localidades
import { programarViejos } from '../utils/mantenimiento.js'
import pool from '../utils/db.js'
import { leerGeo, coordenada, zonaDelPunto } from '../utils/geo.js'
import { acomodarCasas } from '../utils/coberturaCasas.js'
import { buscarLugares, barriosDe } from '../utils/osm.js'

// ── PROVINCIAS ────────────────────────────────────────────────────────────────
export async function listProvincias(req, res) {
  const [rows] = await pool.execute(
    `SELECT id, nombre, codigo, activo FROM provincias ORDER BY nombre ASC`
  )
  res.json(rows)
}

export async function createProvincia(req, res) {
  const { nombre, codigo } = req.body
  if (!nombre?.trim()) return res.status(400).json({ error: 'Nombre requerido' })
  const [r] = await pool.execute(
    `INSERT INTO provincias (nombre, codigo) VALUES (?, ?)`,
    [nombre.trim(), codigo?.trim() || null]
  )
  res.status(201).json({ id: r.insertId, nombre, codigo })
}

export async function updateProvincia(req, res) {
  const { nombre, codigo, activo } = req.body
  await pool.execute(
    `UPDATE provincias SET nombre=?, codigo=?, activo=? WHERE id=?`,
    [nombre, codigo, activo ? 1 : 0, req.params.id]
  )
  res.json({ ok: true })
}

// ── LOCALIDADES ───────────────────────────────────────────────────────────────
export async function listLocalidades(req, res) {
  const { provincia_id } = req.query
  let sql = `SELECT l.id, l.nombre, l.activo, l.provincia_id, p.nombre as provincia
             FROM localidades l JOIN provincias p ON p.id = l.provincia_id`
  const params = []
  if (provincia_id) { sql += ' WHERE l.provincia_id = ?'; params.push(provincia_id) }
  sql += ' ORDER BY p.nombre ASC, l.nombre ASC'
  const [rows] = await pool.execute(sql, params)
  res.json(rows)
}

export async function createLocalidad(req, res) {
  const { nombre, provincia_id } = req.body
  if (!nombre?.trim() || !provincia_id) return res.status(400).json({ error: 'Nombre y provincia requeridos' })
  const [r] = await pool.execute(
    `INSERT INTO localidades (nombre, provincia_id) VALUES (?, ?)`,
    [nombre.trim(), provincia_id]
  )
  res.status(201).json({ id: r.insertId, nombre, provincia_id })
}

export async function updateLocalidad(req, res) {
  const nombre = String(req.body.nombre || '').trim()
  if (!nombre) return res.status(400).json({ error: 'Nombre requerido' })
  await pool.execute(`UPDATE localidades SET nombre=?, activo=? WHERE id=?`, [nombre, req.body.activo ? 1 : 0, req.params.id])
  res.json({ ok: true })
}

// Se borra solo si no la usa nadie; si no, se desactiva
export async function deleteLocalidad(req, res) {
  const [[u]] = await pool.query(
    `SELECT (SELECT COUNT(*) FROM zonas WHERE localidad_id = ?) + (SELECT COUNT(*) FROM propiedades WHERE localidad_id = ?) AS n`, [req.params.id, req.params.id])
  if (u.n > 0) return res.status(409).json({ error: 'Esa ciudad tiene zonas o casas cargadas. Desactivala en lugar de borrarla.' })
  await pool.execute(`DELETE FROM localidades WHERE id=?`, [req.params.id])
  res.json({ ok: true })
}

export async function deleteProvincia(req, res) {
  const [[u]] = await pool.query(`SELECT COUNT(*) AS n FROM localidades WHERE provincia_id = ?`, [req.params.id])
  if (u.n > 0) return res.status(409).json({ error: 'Esa provincia tiene ciudades. Desactivala en lugar de borrarla.' })
  await pool.execute(`DELETE FROM provincias WHERE id=?`, [req.params.id])
  res.json({ ok: true })
}

// ── MAPA ──────────────────────────────────────────────────────────────────────
// GET /api/catalogo/cobertura/verificar?lat=&lng= — ¿llegamos a ese punto?
export async function verificarCobertura(req, res) {
  const p = coordenada(req.query.lat, req.query.lng)
  if (!p) return res.status(400).json({ error: 'Ubicación inválida' })
  const r = await zonaDelPunto(p)
  res.json({
    en_cobertura: r.zona ? true : (r.excluida || (r.hay_mapa && !r.sin_dibujar.length) ? false : null),
    excluida: r.excluida, hay_mapa: r.hay_mapa,
    zona: r.zona ? { id: r.zona.id, nombre: r.zona.nombre, localidad_id: r.zona.localidad_id, localidad: r.zona.localidad } : null,
  })
}

// GET /api/catalogo/mapa/buscar?q= — límites reales de una ciudad o barrio
export async function buscarEnMapa(req, res) {
  if (String(req.query.q || '').trim().length < 3) return res.status(400).json({ error: 'Escribí al menos 3 letras' })
  try { res.json(await buscarLugares(req.query.q)) } catch (e) { res.status(e.status || 502).json({ error: e.message }) }
}

// GET /api/catalogo/mapa/barrios?osm=relation/123 — los barrios de esa ciudad
export async function barriosDeCiudad(req, res) {
  try { res.json(await barriosDe(req.query.osm)) } catch (e) { res.status(e.status || 502).json({ error: e.message }) }
}

// POST /api/catalogo/zonas/varias { localidad_id, excluida?, zonas:[{nombre, geo}] }
export async function crearVariasZonas(req, res) {
  const localidadId = Number(req.body.localidad_id) || null
  const lista = Array.isArray(req.body.zonas) ? req.body.zonas.slice(0, 300) : []
  const [[loc]] = await pool.execute(`SELECT id FROM localidades WHERE id = ?`, [localidadId])
  if (!loc) return res.status(400).json({ error: 'Elegí la ciudad' })
  let creadas = 0, cambiadas = 0
  const repetidas = [], sin_limite = [], excluida = req.body.excluida ? 1 : 0
  for (const z of lista) {
    const nombre = String(z.nombre || '').trim().slice(0, 100), geo = leerGeo(z.geo)
    if (!nombre) continue
    if (!geo) { sin_limite.push(nombre); continue }
    try {
      await pool.execute(`INSERT INTO zonas (nombre, localidad_id, activo, excluida, geo) VALUES (?, ?, 1, ?, ?)`,
        [nombre, localidadId, excluida, JSON.stringify(geo)])
      creadas++
    } catch (e) {
      if (e.code !== 'ER_DUP_ENTRY') throw e
      // Ya estaba cargado: se da vuelta (de "vamos" a "no vamos" o al revés) sin perder el límite que haya dibujado
      const [r] = await pool.query(`UPDATE zonas SET excluida = ?, activo = 1, geo = COALESCE(geo, ?) WHERE localidad_id = ? AND nombre = ? AND (excluida <> ? OR activo = 0)`, [excluida, JSON.stringify(geo), localidadId, nombre, excluida])
      if (r.affectedRows) cambiadas++; else repetidas.push(nombre)
    }
  }
  res.status(201).json({ ok: true, creadas, cambiadas, repetidas, sin_limite, casas: await acomodarCasas() })
}

// ── ZONAS ─────────────────────────────────────────────────────────────────────
export async function listZonas(req, res) {
  const [rows] = await pool.execute(
    `SELECT z.id, z.nombre, z.descripcion, z.activo, z.localidad_id, z.excluida, z.geo,
            l.nombre as localidad, p.nombre as provincia
     FROM zonas z
     LEFT JOIN localidades l ON l.id = z.localidad_id
     LEFT JOIN provincias  p ON p.id = l.provincia_id
     ${req.user?.rol === 'user' ? 'WHERE z.activo = 1 AND z.excluida = 0' : ''}
     ORDER BY p.nombre ASC, l.nombre ASC, z.nombre ASC`
  )
  res.json(rows.map(z => ({ ...z, geo: leerGeo(z.geo), excluida: !!z.excluida })))
}

// La zona de trabajo ES la zona de cobertura que ve el cliente, así que
// siempre tiene que decir en qué ciudad está.
async function validarZona(body, actual = {}) {
  const valor = (k) => (body[k] === undefined ? actual[k] : body[k])
  const nombre = String(valor('nombre') || '').trim()
  const localidadId = valor('localidad_id') ? Number(valor('localidad_id')) : null
  if (!nombre) return { error: 'Nombre requerido' }
  if (!localidadId) return { error: 'Elegí la ciudad de la zona: es la que ve el cliente como cobertura.' }
  const [[loc]] = await pool.execute(`SELECT id FROM localidades WHERE id = ?`, [localidadId])
  if (!loc) return { error: 'La ciudad elegida no existe' }
  const descripcion = valor('descripcion') ? String(valor('descripcion')).trim() || null : null
  const activo = body.activo === undefined ? (actual.activo ?? 1) : (body.activo ? 1 : 0)
  let geo = actual.geo || null
  if (body.geo !== undefined) {
    const g = leerGeo(body.geo)
    if (body.geo && !g) return { error: 'El dibujo de la zona no es válido' }
    geo = g ? JSON.stringify(g) : null
  }
  const excluida = body.excluida === undefined ? (actual.excluida ?? 0) : (body.excluida ? 1 : 0)
  if (excluida && !geo) return { error: 'Para marcar un barrio donde no van, hay que tener su límite en el mapa' }
  return { nombre, descripcion, localidadId, activo, geo, excluida }
}

const zonaRepetida = (e) => e?.code === 'ER_DUP_ENTRY'
  ? 'Ya hay una zona con ese nombre en esa ciudad'
  : null

export async function createZona(req, res) {
  const z = await validarZona(req.body)
  if (z.error) return res.status(400).json({ error: z.error })
  try {
    const [r] = await pool.execute(
      `INSERT INTO zonas (nombre, descripcion, localidad_id, activo, geo, excluida) VALUES (?, ?, ?, ?, ?, ?)`,
      [z.nombre, z.descripcion, z.localidadId, z.activo, z.geo, z.excluida]
    )
    res.status(201).json({ id: r.insertId, casas: await acomodarCasas() })
  } catch (e) {
    if (zonaRepetida(e)) return res.status(409).json({ error: zonaRepetida(e) })
    throw e
  }
}

export async function updateZona(req, res) {
  const [[actual]] = await pool.execute(`SELECT * FROM zonas WHERE id = ?`, [req.params.id])
  if (!actual) return res.status(404).json({ error: 'Zona no encontrada' })
  const z = await validarZona(req.body, actual)
  if (z.error) return res.status(400).json({ error: z.error })
  try {
    await pool.execute(
      `UPDATE zonas SET nombre=?, descripcion=?, localidad_id=?, activo=?, geo=?, excluida=? WHERE id=?`,
      [z.nombre, z.descripcion, z.localidadId, z.activo, z.geo, z.excluida, req.params.id]
    )
    const toca = ['geo', 'excluida', 'activo'].some(k => req.body[k] !== undefined)
    res.json({ ok: true, casas: toca ? await acomodarCasas() : null })
  } catch (e) {
    if (zonaRepetida(e)) return res.status(409).json({ error: zonaRepetida(e) })
    throw e
  }
}

// GET /api/catalogo/cobertura — lo que ve el cliente al cargar un lugar:
// solo las zonas de trabajo ACTIVAS, agrupadas por ciudad. Son exactamente
// las mismas zonas que el staff administra en Ajustes → Zonas.
export async function listCobertura(req, res) {
  const [rows] = await pool.execute(
    `SELECT z.id, z.nombre, z.descripcion, z.localidad_id,
            l.nombre AS localidad, p.nombre AS provincia
     FROM zonas z
     LEFT JOIN localidades l ON l.id = z.localidad_id
     LEFT JOIN provincias  p ON p.id = l.provincia_id
     WHERE z.activo = 1 AND z.excluida = 0 AND COALESCE(l.activo, 1) = 1 AND COALESCE(p.activo, 1) = 1
     ORDER BY (z.localidad_id IS NULL), p.nombre, l.nombre, z.nombre`
  )
  const ciudades = []
  const porClave = new Map()
  for (const z of rows) {
    const clave = z.localidad_id ?? 'otras'
    if (!porClave.has(clave)) {
      const c = {
        localidad_id: z.localidad_id ?? null,
        nombre: z.localidad || 'Otras zonas',
        provincia: z.provincia || null,
        zonas: [],
        sin_servicio: [],        // barrios de esa ciudad donde no se va
      }
      porClave.set(clave, c)
      ciudades.push(c)
    }
    porClave.get(clave).zonas.push({ id: z.id, nombre: z.nombre, descripcion: z.descripcion })
  }
  // Para dibujar la cobertura en el mapa (con los barrios donde no se llega)
  const [mapa] = await pool.execute(`SELECT id, nombre, localidad_id, geo, excluida FROM zonas WHERE activo = 1 AND geo IS NOT NULL ORDER BY nombre`)
  for (const z of mapa) if (z.excluida) porClave.get(z.localidad_id ?? 'otras')?.sin_servicio.push(z.nombre)
  res.json({ ciudades, mapa: mapa.map(z => ({ id: z.id, nombre: z.nombre, excluida: !!z.excluida, geo: leerGeo(z.geo) })).filter(z => z.geo) })
}

export async function deleteZona(req, res) {
  await pool.execute(`DELETE FROM zonas WHERE id=?`, [req.params.id])
  await acomodarCasas()
  res.json({ ok: true })
}

// ── TIPOS DE TRABAJO ──────────────────────────────────────────────────────────
export async function listTiposTrabajo(req, res) {
  const [tipos] = await pool.execute(
    `SELECT id, nombre, descripcion, icono, duracion_min, activo FROM tipos_trabajo ORDER BY nombre ASC`
  )
  const [subtipos] = await pool.execute(
    `SELECT id, tipo_trabajo_id, nombre, descripcion, garantia_meses, mantenimiento_meses, duracion_min, activo
     FROM subtipos_trabajo ORDER BY nombre ASC`
  )
  // Anidar subtipos dentro de su tipo
  const result = tipos.map(t => ({
    ...t,
    subtipos: subtipos.filter(s => s.tipo_trabajo_id === t.id)
  }))
  res.json(result)
}

// Tiempo estimado en minutos (15 min a 99 h)
const minutos = (v, def) => { const n = Math.round(Number(v)); return n >= 15 ? Math.min(n, 5940) : def }

export async function createTipoTrabajo(req, res) {
  const { nombre, descripcion, icono } = req.body
  if (!nombre?.trim()) return res.status(400).json({ error: 'Nombre requerido' })
  const [r] = await pool.execute(
    `INSERT INTO tipos_trabajo (nombre, descripcion, icono, duracion_min) VALUES (?, ?, ?, ?)`,
    [nombre.trim(), descripcion || null, icono || 'construct-outline', minutos(req.body.duracion_min, 60)]
  )
  res.status(201).json({ id: r.insertId })
}

export async function updateTipoTrabajo(req, res) {
  const { nombre, descripcion, icono, activo } = req.body
  await pool.execute(
    `UPDATE tipos_trabajo SET nombre=?, descripcion=?, icono=?, activo=?, duracion_min=COALESCE(?, duracion_min) WHERE id=?`,
    [nombre, descripcion ?? null, icono, activo ? 1 : 0, minutos(req.body.duracion_min, null), req.params.id]
  )
  res.json({ ok: true })
}

export async function deleteTipoTrabajo(req, res) {
  await pool.execute(`DELETE FROM tipos_trabajo WHERE id=?`, [req.params.id])
  res.json({ ok: true })
}

// ── SUBTIPOS DE TRABAJO ───────────────────────────────────────────────────────
export async function createSubtipo(req, res) {
  const { tipo_trabajo_id, nombre, descripcion, garantia_meses } = req.body
  if (!nombre?.trim() || !tipo_trabajo_id) return res.status(400).json({ error: 'Nombre y tipo requeridos' })
  const [r] = await pool.execute(
    `INSERT INTO subtipos_trabajo (tipo_trabajo_id, nombre, descripcion, garantia_meses, duracion_min, mantenimiento_meses)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [tipo_trabajo_id, nombre.trim(), descripcion || null, garantia_meses || 0, minutos(req.body.duracion_min, null), cadaMeses(req.body.mantenimiento_meses) || null]
  )
  res.status(201).json({ id: r.insertId })
}

// 0 = no se repite · sin dato = no se toca (apps sin actualizar)
const cadaMeses = (v) => (v === undefined ? null : Math.min(Math.max(Math.round(Number(v)) || 0, 0), 60))
export async function updateSubtipo(req, res) {
  const cada = cadaMeses(req.body.mantenimiento_meses)
  const { nombre, descripcion, garantia_meses, activo } = req.body
  await pool.execute(
    `UPDATE subtipos_trabajo SET nombre=?, descripcion=?, garantia_meses=?, activo=?, duracion_min=?, mantenimiento_meses=COALESCE(?, mantenimiento_meses) WHERE id=?`,
    [nombre, descripcion ?? null, garantia_meses || 0, activo ? 1 : 0, minutos(req.body.duracion_min, null), cada, req.params.id]
  )
  // Los que ya se hicieron también entran en la cuenta
  const sumados = cada > 0 ? await programarViejos(Number(req.params.id)).catch(e => { console.error('[mantenimiento]', e.message); return 0 }) : 0
  res.json({ ok: true, sumados })
}

export async function deleteSubtipo(req, res) {
  await pool.execute(`DELETE FROM subtipos_trabajo WHERE id=?`, [req.params.id])
  res.json({ ok: true })
}

// ── TECNICO ZONAS ─────────────────────────────────────────────────────────────
export async function getTecnicoZonas(req, res) {
  const [rows] = await pool.execute(
    `SELECT tz.zona_id, (SELECT u.zona_base_id FROM users u WHERE u.id = tz.tecnico_id) <=> tz.zona_id AS es_base, z.nombre as zona, z.localidad_id,
            l.nombre as localidad, p.nombre as provincia
     FROM tecnico_zonas tz
     JOIN zonas z ON z.id = tz.zona_id
     LEFT JOIN localidades l ON l.id = z.localidad_id
     LEFT JOIN provincias  p ON p.id = l.provincia_id
     WHERE tz.tecnico_id = ?`,
    [req.params.tecnicoId]
  )
  res.json(rows)
}

export async function setTecnicoZonas(req, res) {
  // Reemplaza todas las zonas del técnico
  const { zona_ids } = req.body // array de IDs
  const tecnicoId = req.params.tecnicoId

  await pool.execute(`DELETE FROM tecnico_zonas WHERE tecnico_id = ?`, [tecnicoId])

  if (zona_ids?.length) {
    const values = zona_ids.map(zid => [tecnicoId, zid])
    await pool.query(`INSERT INTO tecnico_zonas (tecnico_id, zona_id) VALUES ?`, [values])
  }
  // Dónde vive: se lo prefiere para esa zona. Tiene que ser una de las suyas.
  if (req.body.zona_base_id !== undefined) await pool.query(`UPDATE users SET zona_base_id = ? WHERE id = ?`, [Number(req.body.zona_base_id) || null, tecnicoId])
  await pool.query(`UPDATE users SET zona_base_id = NULL WHERE id = ? AND zona_base_id NOT IN (SELECT zona_id FROM tecnico_zonas WHERE tecnico_id = ?)`, [tecnicoId, tecnicoId])
  res.json({ ok: true })
}
