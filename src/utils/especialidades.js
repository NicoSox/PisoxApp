// src/utils/especialidades.js
// Especialidades de cada técnico (dic 2026): en qué rubros (tipos de trabajo)
// puede recibir visitas y trabajos. Las define administración.
// Sin ninguna cargada = hace de todo (así nadie deja de recibir lo que recibía).
import pool from './db.js'

// Condición SQL para filtrar técnicos (alias tz.tecnico_id) por rubro.
// Si no hay rubro (null), no filtra.
export function filtroEspecialidad(tipoTrabajoId, columnaTecnico = 'tz.tecnico_id') {
  const id = Number(tipoTrabajoId) || null
  if (!id) return { sql: '', params: [] }
  return {
    sql: ` AND (NOT EXISTS (SELECT 1 FROM tecnico_especialidades te WHERE te.tecnico_id = ${columnaTecnico})
             OR EXISTS (SELECT 1 FROM tecnico_especialidades te2 WHERE te2.tecnico_id = ${columnaTecnico} AND te2.tipo_trabajo_id = ?))`,
    params: [id],
  }
}

// { [userId]: [tipo_trabajo_id, ...] }
export async function especialidadesDe(ids) {
  if (!ids.length) return {}
  const [rows] = await pool.query(
    `SELECT tecnico_id, tipo_trabajo_id FROM tecnico_especialidades WHERE tecnico_id IN (?)`, [ids]
  )
  const out = {}
  for (const r of rows) (out[r.tecnico_id] ||= []).push(r.tipo_trabajo_id)
  return out
}

// Reemplaza las especialidades de un técnico (array vacío = todo)
export async function guardarEspecialidades(tecnicoId, lista) {
  const ids = [...new Set((Array.isArray(lista) ? lista : []).map(Number).filter(n => n > 0))]
  let validos = []
  if (ids.length) {
    const [rows] = await pool.query(`SELECT id FROM tipos_trabajo WHERE id IN (?)`, [ids])
    validos = rows.map(r => r.id)
  }
  await pool.execute(`DELETE FROM tecnico_especialidades WHERE tecnico_id = ?`, [tecnicoId])
  for (const t of validos) {
    await pool.execute(`INSERT IGNORE INTO tecnico_especialidades (tecnico_id, tipo_trabajo_id) VALUES (?, ?)`, [tecnicoId, t])
  }
  return validos
}
