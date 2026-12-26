// src/controllers/configuracionController.js
import pool from '../utils/db.js'
import { esFecha } from '../utils/agenda.js'
import { asegurarFeriados } from '../utils/feriados.js'

export async function getConfiguracion(req, res) {
  const [rows] = await pool.execute(
    `SELECT clave, valor, descripcion FROM configuracion ORDER BY clave ASC`
  )
  // Devolver como objeto clave:valor para fácil uso en el frontend
  const config = {}
  // Cómo se reparte la plata no es asunto de los clientes ni de los técnicos
  const admin = ['admin', 'superadmin'].includes(req.user?.rol)
  rows.forEach(r => { if (admin || !/^(reparto_|admin_paga|encargado_elige|avisar_cambios)/.test(r.clave)) config[r.clave] = r.valor })
  res.json(config)
}

export async function updateConfiguracion(req, res) {
  const updates = req.body // { clave: valor, ... }
  if (!updates || typeof updates !== 'object') {
    return res.status(400).json({ error: 'Body inválido' })
  }

  const entries = Object.entries(updates)
  if (!entries.length) return res.status(400).json({ error: 'Sin datos' })

  // Lo que maneja la agenda se controla: un horario mal cargado deja a todos sin turnos
  const c = updates, hora = /^([01]\d|2[0-3]):[0-5]\d$/
  for (const f of ['manana', 'tarde']) {
    const a = c[`horario_${f}_desde`], b = c[`horario_${f}_hasta`]
    if ((a !== undefined && !hora.test(a)) || (b !== undefined && !hora.test(b))) return res.status(400).json({ error: 'Las horas van como 08:00' })
    if (a && b && a >= b) return res.status(400).json({ error: `El horario de la ${f === 'manana' ? 'mañana' : 'tarde'} termina antes de empezar` })
  }
  if (c.horario_manana_hasta && c.horario_tarde_desde && c.horario_manana_hasta > c.horario_tarde_desde) {
    return res.status(400).json({ error: 'La tarde no puede empezar antes de que termine la mañana' })
  }
  for (const k of ['dias_laborales', 'dias_relevamiento']) {
    if (c[k] !== undefined && !/^[0-6](,[0-6])*$/.test(String(c[k]))) return res.status(400).json({ error: 'Elegí al menos un día' })
  }

  const h = c.horas_max_dia === undefined ? null : parseFloat(String(c.horas_max_dia).replace(',', '.'))
  if (h !== null && !(h >= 1 && h <= 12)) return res.status(400).json({ error: 'Las horas por día van de 1 a 12' })
  for (const [k, t] of [['aviso_baja_horas', 'El aviso del técnico'], ['cambio_cliente_horas', 'El cambio de turno del cliente']]) if (c[k] !== undefined && !(Number(c[k]) >= 0 && Number(c[k]) <= 168)) return res.status(400).json({ error: `${t} va de 0 a 168 horas` })
  if (c.velocidad_kmh !== undefined && !(Number(c.velocidad_kmh) >= 5 && Number(c.velocidad_kmh) <= 90)) return res.status(400).json({ error: 'La velocidad va de 5 a 90 km/h' })
  if (c.horas_pico && !String(c.horas_pico).split(',').every(t => /^\s*([01]\d|2[0-3]):[0-5]\d\s*-\s*([01]\d|2[0-3]):[0-5]\d\s*$/.test(t))) return res.status(400).json({ error: 'Las horas pico van como 07:00-09:00, 12:00-14:00' })

  if (c.reparto_jefe_pct !== undefined && !(Number(String(c.reparto_jefe_pct).replace(',', '.')) >= 0 && Number(String(c.reparto_jefe_pct).replace(',', '.')) <= 100)) return res.status(400).json({ error: 'El porcentaje del jefe va de 0 a 100' })
  if (c.reparto_desde !== undefined && !esFecha(c.reparto_desde)) return res.status(400).json({ error: 'La fecha del reparto no es válida' })

  await Promise.all(entries.map(([clave, valor]) =>
    pool.execute(
      `INSERT INTO configuracion (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)`,
      [String(clave).slice(0, 100), String(valor)]
    )
  ))

  res.json({ ok: true })
}


// ── Feriados: días en que no se dan turnos ───────────────────────────────────
export async function listFeriados(_req, res) {
  await asegurarFeriados()
  const [rows] = await pool.query(
    `SELECT DATE_FORMAT(f.fecha, '%Y-%m-%d') AS fecha, f.nombre, f.se_trabaja, f.propio, (SELECT COUNT(DISTINCT b.tipo, b.ref_id) FROM agenda_bloques b WHERE b.fecha = f.fecha) AS turnos
     FROM feriados f WHERE f.fecha >= CURDATE() ORDER BY f.fecha`)
  res.json(rows.map(r => ({ ...r, se_trabaja: !!r.se_trabaja, propio: !!r.propio })))
}
export async function guardarFeriado(req, res) {
  const { fecha } = req.body, nombre = String(req.body.nombre || '').trim().slice(0, 80)
  if (!esFecha(fecha)) return res.status(400).json({ error: 'Fecha inválida' })
  if (!nombre) return res.status(400).json({ error: 'Poné un nombre' })
  await pool.query(`INSERT INTO feriados (fecha, nombre, propio) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE nombre = VALUES(nombre), se_trabaja = 0`, [fecha, nombre])
  const [[n]] = await pool.query(`SELECT COUNT(DISTINCT tipo, ref_id) AS n FROM agenda_bloques WHERE fecha = ?`, [fecha])
  res.status(201).json({ ok: true, turnos: Number(n.n) })
}
export async function cambiarFeriado(req, res) {
  await pool.query(`UPDATE feriados SET se_trabaja = ? WHERE fecha = ?`, [req.body.se_trabaja ? 1 : 0, req.params.fecha])
  res.json({ ok: true })
}
export async function borrarFeriado(req, res) {
  await pool.query(`DELETE FROM feriados WHERE fecha = ? AND propio = 1`, [req.params.fecha])
  res.json({ ok: true })
}
