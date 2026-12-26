// src/controllers/scheduleMLController.js
// Gestión de la rotación de técnicos en Mercado Libre
import pool from '../utils/db.js'
import { choquesConMeli, cargarMeli, diaMeli, esFecha, ahora, sumarDias } from '../utils/agenda.js'
import { moverDia, volverDia, listarMovidos } from '../utils/meliMovidos.js'

// GET /api/schedule-ml — lista todos los registros con info del técnico
export async function listarSchedule(req, res) {
  const [rows] = await pool.execute(
    `SELECT s.id, s.tecnico_id, u.nombre as tecnico_nombre,
            s.semana_del_mes, s.dia_semana,
            DATE_FORMAT(s.fecha, '%Y-%m-%d') AS fecha,
            s.es_bucle, s.activo
     FROM schedule_mercadolibre s
     JOIN users u ON u.id = s.tecnico_id
     WHERE s.activo = 1
     ORDER BY s.semana_del_mes ASC, s.dia_semana ASC, s.fecha ASC`
  )
  res.json(rows)
}

// POST /api/schedule-ml — crear entrada
// Dos modos:
//  - Bucle (recurrente): { tecnico_id, semana_del_mes, dia_semana, es_bucle: 1 }
//  - Puntual (un solo día, fuera del bucle): { tecnico_id, fecha: 'YYYY-MM-DD', es_bucle: 0 }
export async function crearSchedule(req, res) {
  const { tecnico_id, semana_del_mes, dia_semana, fecha } = req.body
  if (!tecnico_id) {
    return res.status(400).json({ error: 'tecnico_id es requerido' })
  }

  // El admin (supervisor) arma la rotación solo con técnicos que superadmin
  // habilitó para Meli; superadmin al asignar un día lo habilita.
  if (req.user.rol !== 'superadmin') {
    const [[tec]] = await pool.execute(`SELECT ml_habilitado FROM users WHERE id = ?`, [tecnico_id])
    if (!tec?.ml_habilitado) {
      return res.status(403).json({ error: 'Ese técnico no está habilitado para Mercado Libre. Lo habilita el admin general.' })
    }
  }

  const esPuntual = fecha != null && fecha !== ''

  if (esPuntual) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
      return res.status(400).json({ error: 'Fecha inválida (YYYY-MM-DD)' })
    }
    // La clave única no cubre los días puntuales: sin esto, tocar dos veces
    // "Guardar" dejaba el mismo día cargado dos veces.
    const [[ya]] = await pool.execute(`SELECT id FROM schedule_mercadolibre WHERE tecnico_id = ? AND fecha = ? AND es_bucle = 0 LIMIT 1`, [tecnico_id, fecha])
    let id = ya?.id
    if (ya) await pool.execute(`UPDATE schedule_mercadolibre SET activo = 1 WHERE id = ?`, [ya.id])
    else [{ insertId: id }] = await pool.execute(`INSERT INTO schedule_mercadolibre (tecnico_id, semana_del_mes, dia_semana, fecha, es_bucle) VALUES (?, NULL, NULL, ?, 0)`, [tecnico_id, fecha])
    await pool.execute(`UPDATE users SET ml_habilitado = 1 WHERE id = ?`, [tecnico_id])
    return res.status(201).json({ id: id || null, ok: true, choques: await choquesConMeli(tecnico_id, f => f === fecha) })
  }

  if (!semana_del_mes || !dia_semana) {
    return res.status(400).json({ error: 'semana_del_mes y dia_semana son requeridos (o fecha, para un día puntual)' })
  }
  const [r] = await pool.execute(
    `INSERT INTO schedule_mercadolibre (tecnico_id, semana_del_mes, dia_semana, fecha, es_bucle)
     VALUES (?, ?, ?, NULL, 1)
     ON DUPLICATE KEY UPDATE es_bucle = VALUES(es_bucle), activo = 1`,
    [tecnico_id, semana_del_mes, dia_semana]
  )
  // Apenas se le asigna el primer día, queda habilitado para ver la card de
  // ML y marcar presentismo — sin esto, no ve nada de Mercado Libre.
  await pool.execute(`UPDATE users SET ml_habilitado = 1 WHERE id = ?`, [tecnico_id])
  const suyo = (f) => { const [y, m, d] = f.split('-').map(Number); return getSemanaCiclo(y, m - 1, d) === Number(semana_del_mes) && new Date(Date.UTC(y, m - 1, d)).getUTCDay() === Number(dia_semana) }
  res.status(201).json({ id: r.insertId || null, ok: true, choques: await choquesConMeli(tecnico_id, suyo) })
}

// DELETE /api/schedule-ml/:id
export async function eliminarSchedule(req, res) {
  await pool.execute(`DELETE FROM schedule_mercadolibre WHERE id = ?`, [req.params.id])
  res.json({ ok: true })
}

// ── Numeración continua de semanas (real, lunes-viernes) ───────────────────
// Antes se usaba Math.ceil(dia/7), que corta el mes en bloques fijos de 7
// días — eso rompe las semanas reales que empiezan a fin de un mes y
// terminan a principio del siguiente (ej. lunes 29 a viernes 3). Acá se
// numera la semana de forma continua desde un ancla fija (lunes 1/1/2024),
// así una semana real nunca queda partida ni cambia de número según el mes.
const ANCLA_LUNES_MS = Date.UTC(2024, 0, 1) // 1/1/2024 es lunes
const CICLO_SEMANAS  = 4

export function getSemanaCiclo(anio, mesIdx0, dia) {
  const d = Date.UTC(anio, mesIdx0, dia)
  const diffDias  = Math.floor((d - ANCLA_LUNES_MS) / 86400000)
  const semanaAbs = Math.floor(diffDias / 7)
  return ((semanaAbs % CICLO_SEMANAS) + CICLO_SEMANAS) % CICLO_SEMANAS + 1
}

// GET /api/schedule-ml/mes?anio=2026&mes=6 — quién va cada día del mes: rotación,
// días extra y los que se movieron (la misma cuenta que usa la agenda)
export async function getScheduleMes(req, res) {
  const hoy = ahora().fecha, anio = parseInt(req.query.anio, 10) || Number(hoy.slice(0, 4)), mes = Math.min(Math.max(parseInt(req.query.mes, 10) || Number(hoy.slice(5, 7)), 1), 12)
  const [ts] = await pool.query(`SELECT DISTINCT u.id, u.nombre FROM schedule_mercadolibre s JOIN users u ON u.id = s.tecnico_id WHERE s.activo = 1`)
  const o = await cargarMeli(ts.map(t => t.id)), res_ = []
  for (let dia = 1; dia <= new Date(Date.UTC(anio, mes, 0)).getUTCDate(); dia++) {
    const fecha = `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`
    for (const t of ts) {
      const d = diaMeli(o, t.id, fecha)
      if (d) res_.push({ fecha, tecnico_id: t.id, tecnico_nombre: t.nombre, dia_semana: new Date(Date.UTC(anio, mes - 1, dia)).getUTCDay(), semana_del_mes: d.fijo ? getSemanaCiclo(anio, mes - 1, dia) : null, ...(d.fijo ? {} : { es_puntual: true }), ...(d.fijo && d.fijo !== fecha ? { movido_de: d.fijo } : {}) })
    }
  }
  res.json(res_)
}

// ── Mover un día fijo solo por esa vez (feriados, cambios de Meli) ──────────
// GET /api/schedule-ml/movidos?desde=&hasta=
export async function getMovidos(req, res) {
  const hoy = ahora().fecha, desde = esFecha(req.query.desde) ? req.query.desde : sumarDias(hoy, -31), hasta = esFecha(req.query.hasta) ? req.query.hasta : sumarDias(hoy, 92)
  res.json(await listarMovidos(desde, hasta))
}
// POST /api/schedule-ml/mover { fecha, nueva_fecha | null, tecnicos: [id], motivo? }
export async function mover(req, res) {
  const { fecha, nueva_fecha: nueva = null } = req.body, tecnicos = [...new Set([].concat(req.body.tecnicos || []).map(Number).filter(Boolean))].slice(0, 50)
  if (!esFecha(fecha) || (nueva !== null && !esFecha(nueva))) return res.status(400).json({ error: 'Fecha inválida' })
  if (!tecnicos.length) return res.status(400).json({ error: 'Elegí a quién le movés el día' })
  res.json(await moverDia({ fecha, nueva, tecnicos, motivo: String(req.body.motivo || '').trim().slice(0, 120) || null, user: req.user }))
}
// POST /api/schedule-ml/volver { fecha, tecnico_id } — fecha: su día fijo
export async function volver(req, res) {
  if (!esFecha(req.body.fecha) || !Number(req.body.tecnico_id)) return res.status(400).json({ error: 'Faltan datos' })
  res.json(await volverDia({ fecha: req.body.fecha, tecnico: Number(req.body.tecnico_id) }))
}

// ── El técnico consulta si está habilitado para Mercado Libre ──────────────
// Determina si la card de Mercado Libre debe mostrarse en su home.
export async function getMiEstadoML(req, res) {
  const [[row]] = await pool.execute(
    `SELECT ml_habilitado FROM users WHERE id = ?`,
    [req.user.id]
  )
  res.json({ asignado: !!row?.ml_habilitado })
}

// PATCH /api/schedule-ml/habilitar/:tecnicoId  { habilitado: bool }
// Admin/superadmin habilita o revoca manualmente el acceso a ML de un
// técnico, sin necesidad de borrar sus asignaciones de días.
export async function setHabilitadoML(req, res) {
  const { habilitado } = req.body
  await pool.execute(
    `UPDATE users SET ml_habilitado = ? WHERE id = ?`,
    [habilitado ? 1 : 0, req.params.tecnicoId]
  )
  res.json({ ok: true })
}
