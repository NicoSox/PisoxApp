// src/controllers/ubicacionController.js
// ─────────────────────────────────────────────────────────────────────────────
// GPS de los técnicos (dic 2026).
//   · Posición: solo la ÚLTIMA (sin historial), solo en días y horario de
//     trabajo, mientras el técnico tiene la app abierta o va en camino a un
//     trabajo (desde que toca "Estoy yendo" hasta que llega).
//   · Llegada y salida: el técnico la marca y acá se compara con la ubicación
//     de la casa. No se bloquea (el GPS puede fallar): si está lejos queda
//     anotado con la distancia y se avisa a administración.
// ─────────────────────────────────────────────────────────────────────────────
import pool from '../utils/db.js'
import { configAgenda, enHorario, ahora } from '../utils/agenda.js'
import { coordenada, distanciaM, zonasActivas } from '../utils/geo.js'
import { proximo, confirmarSalida, responderMotivo, avanceViaje, cerrarViaje, viajesDeHoy } from '../utils/salidas.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

const TECNICO = (u) => ['tecnico', 'relevador'].includes(u.rol)
const enMetros = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1).replace('.', ',')} km` : `${m} m`)

// Compara con la casa. La imprecisión del GPS (hasta 150 m) juega a favor.
function comparar(marca, casa, radio) {
  if (!casa) return { distancia: null, en_lugar: null }
  const distancia = distanciaM(marca, casa)
  const margen = Math.min(Number(marca.precision) || 0, 150)
  return { distancia, en_lugar: !marca.simulada && distancia - margen <= radio ? 1 : 0 }
}

// POST /api/ubicacion/mia { lat, lng, precision }
export async function guardarPosicion(req, res) {
  if (!TECNICO(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  const p = coordenada(req.body.lat, req.body.lng)
  if (!p) return res.status(400).json({ error: 'Ubicación inválida' })
  const cfg = await configAgenda(), viaje = await avanceViaje(req.user.id, p)
  if (!viaje && (!cfg.seguimiento || !enHorario(cfg))) {
    await pool.query(`DELETE FROM ubicacion_tecnicos WHERE tecnico_id = ?`, [req.user.id])
    return res.json({ guardada: false, viaje })
  }
  await pool.query(
    `INSERT INTO ubicacion_tecnicos (tecnico_id, lat, lng, precision_m, updated_at) VALUES (?, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE lat = VALUES(lat), lng = VALUES(lng), precision_m = VALUES(precision_m), updated_at = NOW()`,
    [req.user.id, p.lat, p.lng, Math.min(Math.round(Number(req.body.precision) || 0), 100000)])
  res.json({ guardada: true, viaje })
}

// GET /api/ubicacion/proximo — a dónde tiene que ir ahora y a qué hora salir
export async function verProximo(req, res) {
  res.json(TECNICO(req.user) ? await proximo(req.user.id) : null)
}
// POST /api/ubicacion/yendo { tipo, ref_id, lat, lng } — "Estoy yendo"
export async function yendo(req, res) {
  if (!TECNICO(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  res.json(await confirmarSalida(req.user.id, req.body))
}
// POST /api/ubicacion/motivo { tipo, ref_id, motivo, texto } — por qué no va
export async function motivo(req, res) {
  if (!TECNICO(req.user)) return res.status(403).json({ error: 'Sin permisos' })
  res.json(await responderMotivo(req.user.id, req.body))
}

async function asignacion(tipo, id) {
  const [[a]] = tipo === 'visita'
    ? await pool.query(
        `SELECT v.id, v.tecnico_asignado_id AS tecnico_id, v.estado, COALESCE(tt.nombre, 'Visita técnica') AS titulo,
                p.id AS propiedad_id, p.nombre AS lugar, p.lat, p.lng, c.user_id
         FROM visitas_tecnicas v JOIN propiedades p ON p.id = v.propiedad_id JOIN clientes c ON c.id = v.cliente_id
         LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id WHERE v.id = ?`, [id])
    : await pool.query(
        `SELECT tc.id, tc.tecnico_id, tc.estado, tc.titulo, p.id AS propiedad_id, p.nombre AS lugar, p.lat, p.lng, c.user_id
         FROM trabajos_cliente tc JOIN propiedades p ON p.id = tc.propiedad_id JOIN clientes c ON c.id = tc.cliente_id
         WHERE tc.id = ?`, [id])
  return a || null
}

const tipoValido = (t) => (t === 'visita' || t === 'trabajo' ? t : null)

// POST /api/ubicacion/marca { tipo, ref_id, evento: 'llegada'|'salida', lat, lng, precision, simulada }
export async function marcar(req, res) {
  const tipo = tipoValido(req.body.tipo), evento = req.body.evento === 'salida' ? 'salida' : 'llegada'
  const a = tipo && await asignacion(tipo, Number(req.body.ref_id) || 0)
  if (!a || !TECNICO(req.user) || a.tecnico_id !== req.user.id) return res.status(404).json({ error: 'No tenés asignado ese trabajo' })
  const abiertos = tipo === 'visita' ? ['pendiente', 'confirmada', 'realizada'] : ['aprobado', 'agendado', 'en_curso', 'completado']
  if (!abiertos.includes(a.estado) || (evento === 'llegada' && ['realizada', 'completado'].includes(a.estado))) {
    return res.status(400).json({ error: 'Ese trabajo ya no está pendiente' })
  }
  // Sin señal igual se puede marcar: queda como "sin verificar" y se avisa
  const sinGps = req.body.sin_gps === true
  const p = sinGps ? null : coordenada(req.body.lat, req.body.lng)
  if (!p && !sinGps) return res.status(400).json({ error: 'No llegó la ubicación del GPS' })
  const precision = Math.round(Number(req.body.precision) || 0)
  if (precision > 500) return res.status(422).json({ error: `El GPS está muy impreciso (±${enMetros(precision)}). Salí a un lugar abierto y probá de nuevo.` })

  const hoy = ahora().fecha
  const [previas] = await pool.query(
    `SELECT evento, en_lugar FROM marcas_tecnico WHERE tipo = ? AND ref_id = ? AND tecnico_id = ? AND fecha = ? ORDER BY id`, [tipo, a.id, req.user.id, hoy])
  if (evento === 'llegada' && previas.some(x => x.evento === 'llegada' && x.en_lugar !== 0)) return res.status(409).json({ error: 'Ya marcaste la llegada' })
  if (evento === 'salida' && !previas.some(x => x.evento === 'llegada')) return res.status(400).json({ error: 'Primero marcá la llegada' })
  if (evento === 'salida' && previas.some(x => x.evento === 'salida')) return res.status(409).json({ error: 'Ya marcaste la salida' })

  const cfg = await configAgenda()
  const simulada = req.body.simulada ? 1 : 0
  const { distancia, en_lugar } = sinGps ? { distancia: null, en_lugar: null } : comparar({ ...p, precision, simulada }, coordenada(a.lat, a.lng), cfg.radioLlegada)
  await pool.query(
    `INSERT INTO marcas_tecnico (tipo, ref_id, tecnico_id, evento, fecha, lat, lng, precision_m, distancia_m, en_lugar, simulada)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [tipo, a.id, req.user.id, evento, hoy, p?.lat ?? null, p?.lng ?? null, sinGps ? null : precision, distancia, en_lugar, simulada])

  if (evento === 'llegada' && en_lugar !== 0) await cerrarViaje(req.user.id, tipo, a.id)
  if (evento === 'llegada') {
    if (tipo === 'trabajo' && a.estado === 'agendado' && en_lugar !== 0) {
      await pool.query(`UPDATE trabajos_cliente SET estado = 'en_curso' WHERE id = ?`, [a.id])
      await pool.query(`UPDATE turnos_agendados SET estado = 'en_curso' WHERE trabajo_id = ? AND estado = 'agendado'`, [a.id])
    }
    if (en_lugar === 1) await notificar(a.user_id, 'Llegó el técnico', `${req.user.nombre} ya está en "${a.lugar}".`, tipo, a.id)
  }
  if (sinGps) await notificarAdmins(`${evento === 'llegada' ? 'Llegada' : 'Salida'} sin verificar`, `${req.user.nombre} marcó la ${evento} de "${a.titulo}" (${a.lugar}) sin señal de GPS.`, tipo, a.id)
  if (en_lugar === 0) {
    await notificarAdmins(evento === 'llegada' ? 'Llegada marcada lejos del lugar' : 'Salida marcada lejos del lugar',
      `${req.user.nombre} marcó la ${evento} de "${a.titulo}" (${a.lugar}) a ${enMetros(distancia)} de la casa${simulada ? ', con una ubicación simulada' : ''}.`, tipo, a.id)
  }
  res.status(201).json({ ok: true, evento, distancia_m: distancia, en_lugar: en_lugar === null ? null : !!en_lugar, precision_m: precision })
}

// GET /api/ubicacion/marcas?tipo=&ref_id=
export async function verMarcas(req, res) {
  const tipo = tipoValido(req.query.tipo)
  const a = tipo && await asignacion(tipo, Number(req.query.ref_id) || 0)
  if (!a || (TECNICO(req.user) && a.tecnico_id !== req.user.id)) return res.status(404).json({ error: 'No encontrado' })
  const [rows] = await pool.query(
    `SELECT m.id, m.evento, DATE_FORMAT(m.fecha, '%Y-%m-%d') AS fecha, m.created_at, m.lat, m.lng, m.precision_m, m.distancia_m, m.en_lugar, m.simulada, u.nombre AS tecnico_nombre
     FROM marcas_tecnico m JOIN users u ON u.id = m.tecnico_id
     WHERE m.tipo = ? AND m.ref_id = ? ${TECNICO(req.user) ? 'AND m.tecnico_id = ?' : ''} ORDER BY m.id`,
    [tipo, a.id, ...(TECNICO(req.user) ? [req.user.id] : [])])
  res.json({
    propiedad_id: a.propiedad_id, lugar: coordenada(a.lat, a.lng),
    marcas: rows.map(r => ({ ...r, lat: r.lat == null ? null : Number(r.lat), lng: r.lng == null ? null : Number(r.lng), en_lugar: r.en_lugar === null ? null : !!r.en_lugar, simulada: !!r.simulada })),
  })
}

// PUT /api/ubicacion/lugar/:id { lat, lng } — administración ubica la casa.
// Las llegadas que ya se marcaron se vuelven a comparar.
export async function ubicarLugar(req, res) {
  const p = coordenada(req.body.lat, req.body.lng)
  if (!p) return res.status(400).json({ error: 'Ubicación inválida' })
  const [r] = await pool.query(`UPDATE propiedades SET lat = ?, lng = ? WHERE id = ?`, [p.lat, p.lng, req.params.id])
  if (!r.affectedRows) return res.status(404).json({ error: 'Lugar no encontrado' })
  const cfg = await configAgenda()
  const [ms] = await pool.query(
    `SELECT m.* FROM marcas_tecnico m
     LEFT JOIN visitas_tecnicas v ON m.tipo = 'visita' AND v.id = m.ref_id
     LEFT JOIN trabajos_cliente t ON m.tipo = 'trabajo' AND t.id = m.ref_id
     WHERE COALESCE(v.propiedad_id, t.propiedad_id) = ?`, [req.params.id])
  for (const m of ms) {
    if (m.lat == null) continue
    const c = comparar({ lat: Number(m.lat), lng: Number(m.lng), precision: m.precision_m, simulada: m.simulada }, p, cfg.radioLlegada)
    await pool.query(`UPDATE marcas_tecnico SET distancia_m = ?, en_lugar = ? WHERE id = ?`, [c.distancia, c.en_lugar, m.id])
  }
  res.json({ ok: true })
}

// GET /api/ubicacion/mapa — administración: zonas, técnicos y lo de hoy
export async function mapa(req, res) {
  const cfg = await configAgenda(), hoy = ahora().fecha
  const zonas = (await zonasActivas()).filter(z => z.geo).map(z => ({ id: z.id, nombre: z.nombre, localidad: z.localidad, geo: z.geo, excluida: !!z.excluida }))
  const [tec] = cfg.seguimiento ? await pool.query(
    `SELECT u.id, u.nombre, ut.lat, ut.lng, ut.precision_m, TIMESTAMPDIFF(MINUTE, ut.updated_at, NOW()) AS hace_min
     FROM ubicacion_tecnicos ut JOIN users u ON u.id = ut.tecnico_id
     WHERE u.activo = 1 AND ut.updated_at > NOW() - INTERVAL 12 HOUR ORDER BY u.nombre`) : [[]]
  const [lugares] = await pool.query(
    `SELECT 'visita' AS tipo, v.id, COALESCE(tt.nombre, 'Visita técnica') AS titulo, p.nombre AS lugar, p.direccion, p.lat, p.lng, v.hora, COALESCE(v.franja_confirmada, v.franja) AS franja, v.estado, u.nombre AS tecnico
     FROM visitas_tecnicas v JOIN propiedades p ON p.id = v.propiedad_id LEFT JOIN users u ON u.id = v.tecnico_asignado_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
     WHERE COALESCE(v.fecha_confirmada, v.fecha_solicitada) = ? AND v.estado <> 'cancelada'
     UNION ALL
     SELECT 'trabajo', tc.id, tc.titulo, p.nombre, p.direccion, p.lat, p.lng, ta.hora, ta.franja, tc.estado, u.nombre
     FROM agenda_bloques b JOIN trabajos_cliente tc ON tc.id = b.ref_id AND b.tipo = 'trabajo' JOIN propiedades p ON p.id = tc.propiedad_id
     LEFT JOIN turnos_agendados ta ON ta.id = (SELECT MAX(x.id) FROM turnos_agendados x WHERE x.trabajo_id = tc.id AND x.estado <> 'cancelado')
     LEFT JOIN users u ON u.id = tc.tecnico_id WHERE b.fecha = ? AND tc.estado <> 'cancelado' GROUP BY tc.id, ta.id`, [hoy, hoy])
  const [marcas] = await pool.query(`SELECT tipo, ref_id, evento, en_lugar, distancia_m, created_at FROM marcas_tecnico WHERE fecha = ? ORDER BY id`, [hoy])
  const viajes = await viajesDeHoy(hoy)
  res.json({
    fecha: hoy, seguimiento: cfg.seguimiento, radio_m: cfg.radioLlegada, zonas,
    tecnicos: tec.map(t => ({ ...t, lat: Number(t.lat), lng: Number(t.lng) })),
    lugares: lugares.map(l => {
      const suyas = marcas.filter(m => m.tipo === l.tipo && m.ref_id === l.id)
      const ll = suyas.filter(m => m.evento === 'llegada').at(-1), sa = suyas.find(m => m.evento === 'salida')
      return { ...l, ...(coordenada(l.lat, l.lng) || { lat: null, lng: null }),
        llegada: ll ? { hora: ll.created_at, en_lugar: ll.en_lugar === null ? null : !!ll.en_lugar, distancia_m: ll.distancia_m } : null, viaje: viajes.find(v => v.tipo === l.tipo && v.ref_id === l.id) || null, salida: sa?.created_at || null }
    }).sort((x, y) => String(x.hora || '99').localeCompare(String(y.hora || '99'))),
  })
}

