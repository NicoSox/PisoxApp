// src/controllers/calendarioController.js
// Calendario único del equipo: días de Mercado Libre, visitas, trabajos,
// licencias y feriados en un solo lugar, para saber con precisión qué día está
// ocupado cada uno y con qué. Más las notas propias de cada día.
import pool from '../utils/db.js'
import { vencimientos } from '../utils/vencimientos.js'
import { listarMovidos } from '../utils/meliMovidos.js'
import { agendaEquipo, aHora, aMin, ahora, esFecha } from '../utils/agenda.js'

const esAdmin = (u) => ['admin', 'superadmin'].includes(u.rol)
const LICENCIA = { vacaciones: 'Vacaciones', dia_libre: 'Día libre', enfermedad: 'Licencia por enfermedad' }
const norm = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase()

/** GET /api/turnos/vencimientos — atrasado, hoy y próximos días. El técnico, lo suyo */
export const getVencimientos = async (req, res) => res.json(await vencimientos(esAdmin(req.user) ? null : req.user.id))

/** GET /api/turnos/calendario?mes=YYYY-MM[&tecnico_id=] — el técnico ve solo el suyo */
export async function getCalendario(req, res) {
  const mes = String(req.query.mes || ahora().fecha.slice(0, 7))
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return res.status(400).json({ error: 'Mes inválido (YYYY-MM)' })
  const [y, m] = mes.split('-').map(Number)
  const desde = `${mes}-01`, dias = new Date(Date.UTC(y, m, 0)).getUTCDate(), hasta = `${mes}-${dias}`
  const soloId = esAdmin(req.user) ? (parseInt(req.query.tecnico_id, 10) || null) : req.user.id

  const ag = await agendaEquipo({ desde, dias, soloId })
  const ids = ag.tecnicos.map(t => t.id)
  const [notas] = await pool.query(
    `SELECT id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, tipo, ref_id, texto, hecha FROM notas_dia WHERE user_id = ? AND fecha BETWEEN ? AND ? ORDER BY hecha, id`, [req.user.id, desde, hasta])
  if (!ids.length) return res.json({ mes, hoy: ahora().fecha, max_min: ag.max_min, dias: ag.dias, tecnicos: [], notas })

  const [[asis], [aus], [hab], [sueltos], [tks]] = await Promise.all([
    pool.query(`SELECT user_id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, MAX(presente) AS presente FROM asistencias WHERE user_id IN (?) AND fecha BETWEEN ? AND ? GROUP BY user_id, fecha`, [ids, desde, hasta]),
    pool.query(`SELECT user_id, tipo, DATE_FORMAT(fecha_desde, '%Y-%m-%d') AS d, DATE_FORMAT(fecha_hasta, '%Y-%m-%d') AS h FROM solicitudes_ausencia WHERE estado = 'aprobada' AND user_id IN (?) AND fecha_desde <= ? AND fecha_hasta >= ?`, [ids, hasta, desde]),
    pool.query(`SELECT id, ml_habilitado FROM users WHERE id IN (?)`, [ids]),
    // Lo que tiene fecha pero no hora reservada: lo de antes de la agenda por
    // horas y lo que se terminó antes de la hora prevista.
    pool.query(
      `SELECT x.*, p.nombre AS lugar, p.direccion, z.nombre AS zona, COALESCE(cf.nombre, u.nombre) AS cliente, ue.id AS encargado_id, ue.nombre AS encargado,
              (SELECT GROUP_CONCAT(ua.nombre ORDER BY ua.nombre SEPARATOR ', ') FROM equipo_trabajo ea JOIN users ua ON ua.id = ea.user_id WHERE ea.tipo = x.tipo AND ea.ref_id = x.ref_id AND ea.acompana = 1) AS acompanan FROM (
         SELECT 'visita' AS tipo, v.id AS ref_id, v.tecnico_asignado_id AS tecnico_id, DATE_FORMAT(COALESCE(v.fecha_confirmada, v.fecha_solicitada), '%Y-%m-%d') AS fecha,
                COALESCE(v.franja_confirmada, v.franja) AS franja, v.hora, v.duracion_min AS min, v.estado, v.propiedad_id, COALESCE(tt.nombre, 'Visita técnica') AS titulo, tt.icono
         FROM visitas_tecnicas v LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
         WHERE v.tecnico_asignado_id IN (?) AND v.estado <> 'cancelada' AND COALESCE(v.fecha_confirmada, v.fecha_solicitada) BETWEEN ? AND ?
         UNION ALL
         SELECT 'visita', v.id, e.user_id, DATE_FORMAT(COALESCE(v.fecha_confirmada, v.fecha_solicitada), '%Y-%m-%d'), COALESCE(v.franja_confirmada, v.franja), v.hora, v.duracion_min, v.estado, v.propiedad_id, COALESCE(tt.nombre, 'Visita técnica'), tt.icono
         FROM equipo_trabajo e JOIN visitas_tecnicas v ON e.tipo = 'visita' AND v.id = e.ref_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
         WHERE e.acompana = 1 AND e.user_id IN (?) AND v.estado <> 'cancelada' AND COALESCE(v.fecha_confirmada, v.fecha_solicitada) BETWEEN ? AND ?
         UNION ALL
         SELECT 'trabajo', t.id, e.user_id, DATE_FORMAT(t.fecha_inicio, '%Y-%m-%d'), NULL, NULL, NULL, t.estado, t.propiedad_id, COALESCE(t.titulo, ti.nombre, 'Trabajo'), ti.icono
         FROM equipo_trabajo e JOIN trabajos_cliente t ON e.tipo = 'trabajo' AND t.id = e.ref_id LEFT JOIN tipos_trabajo ti ON ti.id = t.tipo_trabajo_id
         WHERE e.acompana = 1 AND e.user_id IN (?) AND t.estado IN ('agendado', 'en_curso', 'completado') AND t.fecha_inicio BETWEEN ? AND ?
         UNION ALL
         SELECT 'trabajo', t.id, t.tecnico_id, DATE_FORMAT(t.fecha_inicio, '%Y-%m-%d'), NULL, NULL, NULL, t.estado, t.propiedad_id, COALESCE(t.titulo, ti.nombre, 'Trabajo'), ti.icono
         FROM trabajos_cliente t LEFT JOIN tipos_trabajo ti ON ti.id = t.tipo_trabajo_id
         WHERE t.tecnico_id IN (?) AND t.estado IN ('agendado', 'en_curso', 'completado') AND t.fecha_inicio BETWEEN ? AND ?
       ) x JOIN propiedades p ON p.id = x.propiedad_id JOIN clientes c ON c.id = p.cliente_id JOIN users u ON u.id = c.user_id
       LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id LEFT JOIN zonas z ON z.id = p.zona_id
       LEFT JOIN users ue ON ue.id = IF(x.tipo = 'visita', (SELECT tecnico_asignado_id FROM visitas_tecnicas WHERE id = x.ref_id), (SELECT tecnico_id FROM trabajos_cliente WHERE id = x.ref_id))
       WHERE NOT EXISTS (SELECT 1 FROM agenda_bloques b WHERE b.tipo = x.tipo AND b.ref_id = x.ref_id)`,
      [ids, desde, hasta, ids, desde, hasta, ids, desde, hasta, ids, desde, hasta]),
    pool.query(`SELECT id, codigo, titulo, estado, asignado_a, DATE_FORMAT(COALESCE(fecha_subida, created_at), '%Y-%m-%d') AS fecha FROM tickets WHERE COALESCE(fecha_subida, created_at) >= ? AND COALESCE(fecha_subida, created_at) < DATE_ADD(?, INTERVAL 1 DAY) ORDER BY id`, [desde, hasta]),
  ])
  const movidos = await listarMovidos(desde, hasta, soloId)
  const vino = new Map(asis.map(a => [`${a.user_id}|${a.fecha}`, !!a.presente]))
  const meli = new Map(hab.map(h => [h.id, !!h.ml_habilitado]))

  const tecnicos = ag.tecnicos.map(t => {
    const suyo = norm(t.nombre), quien = norm(t.nombre.split(' ')[0])
    return {
      id: t.id, nombre: t.nombre, rol: t.rol, zona_base: t.zona_base, ml_habilitado: meli.get(t.id) || false,
      dias: Object.fromEntries(Object.entries(t.dias).map(([f, x]) => {
        const presente = vino.get(`${t.id}|${f}`) ?? null
        const va = x.meli || presente === true
        const viene = movidos.find(q => q.tecnico_id === t.id && q.nueva === f), sale = movidos.find(q => q.tecnico_id === t.id && q.fecha === f)
        const extra = sueltos.filter(s => s.tecnico_id === t.id && s.fecha === f).map(s => {
          const d = aMin(s.hora)
          return { tipo: s.tipo, ref_id: s.ref_id, desde: d == null ? null : aHora(d), hasta: d == null || !s.min ? null : aHora(Math.min(d + s.min, 1439)), franja: s.franja, min: s.min || 0, titulo: s.titulo, cliente: s.cliente, lugar: s.lugar, direccion: s.direccion, zona: s.zona, estado: s.estado, icono: s.icono, acompanan: s.acompanan, va_con: s.encargado_id && s.encargado_id !== t.id ? s.encargado : null, viaje_min: 0 }
        })
        const items = [...x.items, ...extra].sort((a, b) => (a.desde || '99').localeCompare(b.desde || '99'))
        const a = aus.find(q => q.user_id === t.id && q.d <= f && q.h >= f)
        const licencia = a ? LICENCIA[a.tipo] || 'Licencia' : !va && x.licencia.length ? (x.licencia.length === 2 ? 'No disponible' : `No disponible a la ${x.licencia[0]}`) : null
        const activos = items.filter(i => !['realizada', 'completado'].includes(i.estado)).length
        const choque = f < ahora().fecha || !activos ? null
          : va ? `Va a Mercado Libre y tiene ${activos === 1 ? 'otra cosa agendada' : `${activos} cosas agendadas`}`
            : a ? `Está de licencia y tiene ${activos === 1 ? 'algo agendado' : `${activos} cosas agendadas`}` : null
        return [f, {
          min: x.min, viaje_min: x.viaje_min, items, licencia, choque,
          meli: va ? { fuera: !x.meli, presente, movido_de: viene?.fecha || null, motivo: viene?.motivo || null } : null,
          // Le tocaba este día y se pasó a otro (o esa vez no va)
          meli_movido: sale ? { a: sale.nueva, motivo: sale.motivo } : null,
          tickets: tks.filter(k => k.fecha === f && (k.asignado_a ? [suyo, quien].includes(norm(k.asignado_a)) : va)).map(({ id, codigo, titulo, estado }) => ({ id, codigo, titulo, estado })),
        }]
      })),
    }
  })
  res.json({ mes, hoy: ahora().fecha, max_min: ag.max_min, dias: ag.dias, tecnicos, notas })
}

// ── Notas del día: son de quien las escribe, nadie más las ve ───────────────
const texto = (v) => String(v ?? '').trim().slice(0, 1000)

export async function crearNota(req, res) {
  const { fecha, tipo = null, ref_id = null } = req.body, t = texto(req.body.texto)
  if (!esFecha(fecha)) return res.status(400).json({ error: 'Fecha inválida' })
  if (!t) return res.status(400).json({ error: 'Escribí la nota' })
  const tp = ['meli', 'visita', 'trabajo'].includes(tipo) ? tipo : null, ref = tp && tp !== 'meli' ? parseInt(ref_id, 10) || null : null
  const [r] = await pool.query(`INSERT INTO notas_dia (user_id, fecha, tipo, ref_id, texto) VALUES (?, ?, ?, ?, ?)`, [req.user.id, fecha, tp, ref, t])
  res.status(201).json({ id: r.insertId, fecha, tipo: tp, ref_id: ref, texto: t, hecha: 0 })
}

export async function editarNota(req, res) {
  const t = req.body.texto === undefined ? null : texto(req.body.texto)
  if (t === '') return res.status(400).json({ error: 'Escribí la nota' })
  const hecha = req.body.hecha === undefined ? null : req.body.hecha ? 1 : 0
  const [r] = await pool.query(`UPDATE notas_dia SET texto = COALESCE(?, texto), hecha = COALESCE(?, hecha) WHERE id = ? AND user_id = ?`, [t, hecha, req.params.id, req.user.id])
  if (!r.affectedRows) return res.status(404).json({ error: 'Nota no encontrada' })
  res.json({ ok: true })
}

export async function borrarNota(req, res) {
  const [r] = await pool.query(`DELETE FROM notas_dia WHERE id = ? AND user_id = ?`, [req.params.id, req.user.id])
  if (!r.affectedRows) return res.status(404).json({ error: 'Nota no encontrada' })
  res.json({ ok: true })
}
