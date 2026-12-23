// src/utils/duracion.js
// Cuánto lleva un trabajo (dic 2026). El tiempo lo define superadmin: en cada
// tipo y subtipo de trabajo, y en cada ítem de la lista de precios. El técnico
// no lo escribe: sale solo de lo que marcó que hay que hacer.
import pool from './db.js'

export async function minutosEstimados(items = [], { tipoTrabajoId, subtipoTrabajoId } = {}) {
  let base = 60
  if (tipoTrabajoId) {
    const [[t]] = await pool.query(`SELECT duracion_min FROM tipos_trabajo WHERE id = ?`, [tipoTrabajoId])
    if (t?.duracion_min) base = t.duracion_min
  }
  if (subtipoTrabajoId) {
    const [[s]] = await pool.query(`SELECT duracion_min FROM subtipos_trabajo WHERE id = ?`, [subtipoTrabajoId])
    if (s?.duracion_min) base = s.duracion_min
  }
  const obra = items.filter(i => i.clase !== 'material')
  if (!obra.length) return base
  const ids = obra.map(i => i.precio_id).filter(Boolean)
  const [rows] = ids.length ? await pool.query(`SELECT id, unidad, minutos FROM lista_precios WHERE id IN (?)`, [ids]) : [[]]
  const lista = Object.fromEntries(rows.map(r => [r.id, r]))
  let total = 0, sinTiempo = false
  for (const i of obra) {
    const p = lista[i.precio_id]
    const min = p?.minutos || ((p?.unidad || i.unidad) === 'hora' ? 60 : (p?.unidad || i.unidad) === 'día' ? 480 : 0)
    if (min) total += min * (Number(i.cantidad) || 1)
    else sinTiempo = true
  }
  if (sinTiempo) total += base        // lo que no tiene tiempo propio usa el del tipo de trabajo
  return Math.min(Math.max(Math.ceil(total / 15) * 15, 15), 5940)
}
