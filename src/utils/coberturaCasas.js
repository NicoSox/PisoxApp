// src/utils/coberturaCasas.js
// Cuando se marca (o se saca) un barrio donde no se da servicio, las casas ya
// cargadas y ubicadas en el mapa se acomodan solas: las que quedaron adentro
// pierden la cobertura y las que vuelven a estar cubiertas la recuperan.
// Los turnos ya dados no se tocan: se informan para que alguien decida.
import pool from './db.js'
import { ahora } from './agenda.js'
import { coordenada, zonaDelPunto, zonasActivas } from './geo.js'

export async function acomodarCasas() {
  const zonas = await zonasActivas(), sin = [], vuelven = new Map()
  const [casas] = await pool.query(`SELECT id, lat, lng, zona_id FROM propiedades WHERE activo = 1 AND lat IS NOT NULL AND lng IS NOT NULL`)
  for (const c of casas) {
    const p = coordenada(c.lat, c.lng)
    if (!p) continue
    const r = await zonaDelPunto(p, zonas)
    if (r.excluida) { if (c.zona_id) sin.push(c.id) }
    else if (r.zona && !c.zona_id) vuelven.set(r.zona.id, [...(vuelven.get(r.zona.id) || []), c.id])
  }
  let turnos = 0, recuperan = 0
  if (sin.length) {
    await pool.query(`UPDATE propiedades SET zona_id = NULL WHERE id IN (?)`, [sin])
    const [[a]] = await pool.query(
      `SELECT COUNT(*) AS n FROM agenda_bloques b LEFT JOIN visitas_tecnicas v ON b.tipo = 'visita' AND v.id = b.ref_id LEFT JOIN trabajos_cliente t ON b.tipo = 'trabajo' AND t.id = b.ref_id
       WHERE b.fecha >= ? AND COALESCE(v.propiedad_id, t.propiedad_id) IN (?)`, [ahora().fecha, sin])
    turnos = a.n
  }
  for (const [zona, ids] of vuelven) { await pool.query(`UPDATE propiedades SET zona_id = ? WHERE id IN (?)`, [zona, ids]); recuperan += ids.length }
  return { sin_cobertura: sin.length, turnos, recuperan }
}

/** Barrios de esa ciudad donde no se va (por si eligen la zona a mano, sin marcar la casa) */
export async function barriosSinServicio(localidadId) {
  if (!localidadId) return []
  const [l] = await pool.query(`SELECT nombre FROM zonas WHERE activo = 1 AND excluida = 1 AND localidad_id = ? ORDER BY nombre`, [localidadId])
  return l.map(x => x.nombre)
}
