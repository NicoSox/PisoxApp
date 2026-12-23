// src/controllers/opinionesController.js
// Encuesta después de cada visita o trabajo, ranking de técnicos y técnicos
// favoritos de cada cliente (dic 2026).
import pool from '../utils/db.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

const DIAS_ENCUESTA = 14
const cliente = async (userId) => (await pool.query(`SELECT id FROM clientes WHERE user_id = ?`, [userId]))[0][0]?.id || null

async function servicio(tipo, id) {
  if (tipo === 'visita') return (await pool.query(`SELECT v.id, v.cliente_id, v.tecnico_asignado_id AS tecnico_id, v.estado = 'realizada' AS listo, COALESCE(tt.nombre, 'Visita técnica') AS titulo FROM visitas_tecnicas v LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id WHERE v.id = ?`, [id]))[0][0]
  if (tipo === 'trabajo') return (await pool.query(`SELECT id, cliente_id, tecnico_id, estado = 'completado' AS listo, titulo FROM trabajos_cliente WHERE id = ?`, [id]))[0][0]
  return null
}

// Guarda (o corrige) la opinión de un servicio terminado
export async function guardarOpinion({ tipo, id, clienteId, puntaje, comentario, omitir }) {
  const s = await servicio(tipo, Number(id) || 0)
  if (!s || s.cliente_id !== clienteId) return { status: 404, error: 'No encontrado' }
  if (!s.listo) return { status: 400, error: 'Se califica cuando está terminado' }
  const n = Math.round(Number(puntaje)), texto = String(comentario || '').trim().slice(0, 500) || null
  if (!omitir && !(n >= 1 && n <= 5)) return { status: 400, error: 'Elegí de 1 a 5 estrellas' }
  const [[antes]] = await pool.query(`SELECT puntaje FROM calificaciones WHERE tipo = ? AND ref_id = ?`, [tipo, s.id])
  if (omitir && antes) return { ok: true, s }
  await pool.query(
    `INSERT INTO calificaciones (tipo, ref_id, cliente_id, tecnico_id, puntaje, comentario) VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE puntaje = VALUES(puntaje), comentario = VALUES(comentario), created_at = CURRENT_TIMESTAMP`, [tipo, s.id, clienteId, s.tecnico_id, omitir ? null : n, omitir ? null : texto])
  if (omitir) return { ok: true, s }
  if (tipo === 'trabajo') await pool.query(`UPDATE trabajos_cliente SET puntaje = ?, comentario_cliente = ? WHERE id = ?`, [n, texto, s.id])
  if (antes?.puntaje == null) {
    await notificarAdmins(n <= 2 ? 'Un cliente quedó disconforme' : 'Nueva calificación', `${'★'.repeat(n)} en "${s.titulo}".${texto ? ` "${texto.slice(0, 120)}"` : ''}`, tipo, s.id)
    if (s.tecnico_id && n >= 4) await notificar(s.tecnico_id, `Te dejaron ${n} estrellas`, texto ? `"${texto.slice(0, 160)}"` : `Por "${s.titulo}".`, 'opinion', null)
  }
  return { ok: true, s }
}

// GET /api/opiniones/pendiente — el último servicio terminado sin opinar (o null)
export async function pendiente(req, res) {
  const cli = await cliente(req.user.id)
  if (!cli) return res.json(null)
  const [[x]] = await pool.query(
    `SELECT * FROM (
       SELECT 'visita' AS tipo, v.id AS ref_id, COALESCE(tt.nombre, 'Visita técnica') AS titulo, p.nombre AS lugar, v.tecnico_asignado_id AS tecnico_id, v.updated_at AS cuando
       FROM visitas_tecnicas v JOIN propiedades p ON p.id = v.propiedad_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
       WHERE v.cliente_id = ? AND v.estado = 'realizada' AND COALESCE(v.fecha_confirmada, v.fecha_solicitada) >= DATE_SUB(CURDATE(), INTERVAL ${DIAS_ENCUESTA} DAY)
       UNION ALL
       SELECT 'trabajo', t.id, t.titulo, p.nombre, t.tecnico_id, t.updated_at FROM trabajos_cliente t JOIN propiedades p ON p.id = t.propiedad_id
       WHERE t.cliente_id = ? AND t.estado = 'completado' AND t.puntaje IS NULL AND t.fecha_fin >= DATE_SUB(CURDATE(), INTERVAL ${DIAS_ENCUESTA} DAY)
     ) s JOIN (SELECT id, nombre AS tecnico FROM users) u ON u.id = s.tecnico_id
     WHERE NOT EXISTS (SELECT 1 FROM calificaciones c WHERE c.tipo = s.tipo COLLATE utf8mb4_unicode_ci AND c.ref_id = s.ref_id)
     ORDER BY s.cuando DESC LIMIT 1`, [cli, cli])
  if (!x) return res.json(null)
  const [[f]] = await pool.query(`SELECT 1 AS si FROM clientes_favoritos WHERE cliente_id = ? AND tecnico_id = ?`, [cli, x.tecnico_id])
  res.json({ tipo: x.tipo, ref_id: x.ref_id, titulo: x.titulo, lugar: x.lugar, tecnico_id: x.tecnico_id, tecnico: x.tecnico, favorito: !!f })
}

// POST /api/opiniones { tipo, ref_id, puntaje, comentario?, favorito? } o { tipo, ref_id, omitir: true }
export async function opinar(req, res) {
  const cli = await cliente(req.user.id)
  if (!cli) return res.status(403).json({ error: 'Solo para clientes' })
  const { tipo, ref_id, puntaje, comentario, omitir, favorito } = req.body
  const r = await guardarOpinion({ tipo, id: ref_id, clienteId: cli, puntaje, comentario, omitir: !!omitir })
  if (r.error) return res.status(r.status).json({ error: r.error })
  if (!omitir && typeof favorito === 'boolean' && r.s.tecnico_id) await ponerFavorito(cli, r.s.tecnico_id, favorito)
  res.json({ ok: true })
}

const ponerFavorito = (cli, tec, si) => (si
  ? pool.query(`INSERT IGNORE INTO clientes_favoritos (cliente_id, tecnico_id) VALUES (?, ?)`, [cli, tec])
  : pool.query(`DELETE FROM clientes_favoritos WHERE cliente_id = ? AND tecnico_id = ?`, [cli, tec]))

// GET /api/opiniones/favoritos — los técnicos que ya fueron a lo del cliente
export async function misTecnicos(req, res) {
  const cli = await cliente(req.user.id)
  if (!cli) return res.json([])
  const [rows] = await pool.query(
    `SELECT u.id, u.nombre, COUNT(*) AS veces, DATE_FORMAT(MAX(s.fecha), '%Y-%m-%d') AS ultima,
            (SELECT ROUND(AVG(c.puntaje), 1) FROM calificaciones c WHERE c.cliente_id = ? AND c.tecnico_id = u.id) AS mi_puntaje,
            EXISTS (SELECT 1 FROM clientes_favoritos f WHERE f.cliente_id = ? AND f.tecnico_id = u.id) AS favorito
     FROM (SELECT tecnico_asignado_id AS tec, COALESCE(fecha_confirmada, fecha_solicitada) AS fecha FROM visitas_tecnicas WHERE cliente_id = ? AND estado = 'realizada'
           UNION ALL SELECT tecnico_id, fecha_fin FROM trabajos_cliente WHERE cliente_id = ? AND estado = 'completado') s
     JOIN users u ON u.id = s.tec AND u.activo = 1 GROUP BY u.id, u.nombre ORDER BY favorito DESC, ultima DESC`, [cli, cli, cli, cli])
  res.json(rows.map(r => ({ ...r, favorito: !!r.favorito, mi_puntaje: r.mi_puntaje == null ? null : Number(r.mi_puntaje) })))
}

// PUT /api/opiniones/favoritos/:id { favorito }
export async function cambiarFavorito(req, res) {
  const cli = await cliente(req.user.id), tec = Number(req.params.id) || 0
  if (!cli) return res.status(403).json({ error: 'Solo para clientes' })
  const [[va]] = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM visitas_tecnicas WHERE cliente_id = ? AND tecnico_asignado_id = ? AND estado = 'realizada') OR EXISTS (SELECT 1 FROM trabajos_cliente WHERE cliente_id = ? AND tecnico_id = ? AND estado = 'completado') AS si`, [cli, tec, cli, tec])
  if (!va.si) return res.status(404).json({ error: 'Ese técnico todavía no fue a tu casa' })
  await ponerFavorito(cli, tec, !!req.body.favorito)
  res.json({ ok: true, favorito: !!req.body.favorito })
}

// Ranking: el promedio se acerca a 4 cuando hay pocas opiniones, así uno con un
// solo 5 no le gana al que tiene cincuenta.
async function armarRanking(dias) {
  const desde = dias ? `AND c.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${dias} DAY)` : ''
  const [rows] = await pool.query(
    `SELECT u.id, u.nombre, u.rol, COUNT(c.puntaje) AS opiniones, AVG(c.puntaje) AS promedio, COALESCE(SUM(c.puntaje), 0) AS suma,
            COALESCE(SUM(c.puntaje = 5), 0) AS e5, COALESCE(SUM(c.puntaje = 4), 0) AS e4, COALESCE(SUM(c.puntaje = 3), 0) AS e3, COALESCE(SUM(c.puntaje = 2), 0) AS e2, COALESCE(SUM(c.puntaje = 1), 0) AS e1,
            (SELECT COUNT(*) FROM clientes_favoritos f WHERE f.tecnico_id = u.id) AS favorito_de,
            (SELECT COUNT(*) FROM solicitudes_baja s WHERE s.tecnico_id = u.id AND s.estado <> 'rechazada' ${dias ? `AND s.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${dias} DAY)` : ''}) AS bajas,
            (SELECT COUNT(*) FROM solicitudes_baja s WHERE s.tecnico_id = u.id AND s.a_tiempo = 0 ${dias ? `AND s.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${dias} DAY)` : ''}) AS bajas_tarde
     FROM users u LEFT JOIN calificaciones c ON c.tecnico_id = u.id AND c.puntaje IS NOT NULL ${desde}
     WHERE u.activo = 1 AND u.rol IN ('tecnico', 'relevador') GROUP BY u.id, u.nombre, u.rol`)
  const l = rows.map(r => {
    const n = Number(r.opiniones)
    return { id: r.id, nombre: r.nombre, rol: r.rol, opiniones: n, promedio: n ? Math.round(Number(r.promedio) * 10) / 10 : null, puntos: n ? (Number(r.suma) + 4 * 5) / (n + 5) : 0,
      estrellas: [r.e5, r.e4, r.e3, r.e2, r.e1].map(Number), favorito_de: Number(r.favorito_de), bajas: Number(r.bajas), bajas_tarde: Number(r.bajas_tarde) }
  }).sort((a, b) => b.puntos - a.puntos || b.opiniones - a.opiniones || a.nombre.localeCompare(b.nombre))
  let puesto = 0
  return l.map(x => ({ ...x, puesto: x.opiniones ? ++puesto : null }))
}
const DIAS = (q) => ([30, 90, 365].includes(Number(q)) ? Number(q) : 0)

// GET /api/opiniones/ranking?dias=90 — administración
export async function ranking(req, res) { res.json(await armarRanking(DIAS(req.query.dias))) }

// GET /api/opiniones?tecnico_id=&bajas=1 — administración
export async function listar(req, res) {
  const w = ['c.puntaje IS NOT NULL'], p = []
  if (Number(req.query.tecnico_id)) { w.push('c.tecnico_id = ?'); p.push(Number(req.query.tecnico_id)) }
  if (req.query.bajas) w.push('c.puntaje <= 3')
  const [rows] = await pool.query(
    `SELECT c.id, c.tipo, c.ref_id, c.puntaje, c.comentario, c.created_at, t.nombre AS tecnico, u.nombre AS cliente FROM calificaciones c
     JOIN clientes cl ON cl.id = c.cliente_id JOIN users u ON u.id = cl.user_id LEFT JOIN users t ON t.id = c.tecnico_id
     WHERE ${w.join(' AND ')} ORDER BY c.created_at DESC, c.id DESC LIMIT 100`, p)
  res.json(rows)
}

// GET /api/opiniones/mias — el técnico ve cómo lo califican (sin decirle quién fue)
export async function mias(req, res) {
  const l = await armarRanking(0), yo = l.find(x => x.id === req.user.id) || null
  const [ultimas] = await pool.query(`SELECT id, puntaje, comentario, DATE_FORMAT(created_at, '%Y-%m') AS mes FROM calificaciones WHERE tecnico_id = ? AND puntaje IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 50`, [req.user.id])
  const [[h]] = await pool.query(
    `SELECT (SELECT COUNT(*) FROM visitas_tecnicas WHERE tecnico_asignado_id = ? AND estado = 'realizada') AS visitas, (SELECT COUNT(*) FROM trabajos_cliente WHERE tecnico_id = ? AND estado = 'completado') AS trabajos`, [req.user.id, req.user.id])
  res.json({ ...(yo ? { opiniones: yo.opiniones, promedio: yo.promedio, estrellas: yo.estrellas, puesto: yo.puesto, favorito_de: yo.favorito_de, bajas_tarde: yo.bajas_tarde } : { opiniones: 0, promedio: null, estrellas: [0, 0, 0, 0, 0], puesto: null, favorito_de: 0, bajas_tarde: 0 }),
    de: l.filter(x => x.opiniones).length, visitas: Number(h.visitas), trabajos: Number(h.trabajos), ultimas })
}
