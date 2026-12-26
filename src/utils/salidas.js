// src/utils/salidas.js
// ─────────────────────────────────────────────────────────────────────────────
// Que el técnico llegue temprano (dic 2026). Para cada cosa del día:
//   1. Se calcula a qué hora tiene que salir (viaje + unos minutos de más) y se
//      le avisa a dónde va.
//   2. Él toca "Estoy yendo". Recién ahí el cliente se entera de que va en
//      camino (más adelante, también podrá verlo en el mapa: sin confirmar, no).
//   3. Si no sale, o sale y no se acerca, la app le pregunta qué pasa. Si no
//      contesta, o si no llega a tiempo, se avisa a administración.
// Las horas se guardan en minutos del día. Una fila por técnico, trabajo y día.
// ─────────────────────────────────────────────────────────────────────────────
import pool from './db.js'
import { ahora, aHora, configAgenda } from './agenda.js'
import { cargarZonas, lugar, minutosViaje } from './viajes.js'
import { coordenada, distanciaM } from './geo.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

export const MOTIVOS = {
  salgo: 'Ya sale', terminando: 'Está terminando el trabajo anterior', transito: 'Hay mucho tránsito',
  vehiculo: 'Tiene un problema con el vehículo', parada: 'Paró a buscar materiales', no_puedo: 'No puede ir', otro: 'Otro motivo',
}
const FINAL = ['realizada', 'completado', 'cancelada', 'cancelado']
const cinco = (m) => aHora(Math.min(Math.ceil(m / 5) * 5, 1439))

// Lo de hoy de esos técnicos, en orden, con las marcas y el viaje de cada cosa
async function delDia(fecha, tecnicoId = null) {
  const [rows] = await pool.query(
    `SELECT b.tecnico_id, b.tipo, b.ref_id, MIN(b.desde) AS desde, MAX(b.hasta) AS hasta, u.nombre AS tecnico, u.zona_base_id,
            p.id AS propiedadId, p.nombre AS lugar, p.direccion, p.referencia, p.lat, p.lng, p.zona_id AS zonaId, c.user_id, c.telefono,
            (SELECT cf.telefono FROM clientes_finales cf WHERE cf.id = p.cliente_final_id) AS telefono_final,
            COALESCE(v.estado, t.estado) AS estado, COALESCE(t.titulo, tt.nombre, 'Visita técnica') AS titulo,
            (SELECT COUNT(*) FROM marcas_tecnico m WHERE m.tipo = b.tipo AND m.ref_id = b.ref_id AND m.tecnico_id = b.tecnico_id AND m.fecha = b.fecha AND m.evento = 'llegada' AND COALESCE(m.en_lugar, 1) = 1) AS llego,
            (SELECT COUNT(*) FROM marcas_tecnico m WHERE m.tipo = b.tipo AND m.ref_id = b.ref_id AND m.tecnico_id = b.tecnico_id AND m.fecha = b.fecha AND m.evento = 'salida') AS salio
     FROM agenda_bloques b JOIN users u ON u.id = b.tecnico_id
     LEFT JOIN visitas_tecnicas v ON b.tipo = 'visita' AND v.id = b.ref_id LEFT JOIN tipos_trabajo tt ON tt.id = v.tipo_trabajo_id
     LEFT JOIN trabajos_cliente t ON b.tipo = 'trabajo' AND t.id = b.ref_id
     JOIN propiedades p ON p.id = COALESCE(v.propiedad_id, t.propiedad_id) JOIN clientes c ON c.id = p.cliente_id
     WHERE b.fecha = ? AND b.tecnico_id = COALESCE(v.tecnico_asignado_id, t.tecnico_id) AND u.activo = 1${tecnicoId ? ' AND b.tecnico_id = ?' : ''}
     GROUP BY b.tecnico_id, b.tipo, b.ref_id ORDER BY b.tecnico_id, desde`, tecnicoId ? [fecha, tecnicoId] : [fecha])
  const porTec = new Map()
  for (const r of rows) { if (!porTec.has(r.tecnico_id)) porTec.set(r.tecnico_id, []); porTec.get(r.tecnico_id).push(r) }
  return porTec
}
const terminado = (r) => r.salio > 0 || FINAL.includes(r.estado)

// Lo próximo a donde tiene que ir, y desde dónde sale
async function proximoDe(lista, cfg, zonas, min) {
  const b = lista.find(r => !terminado(r) && !r.llego && min < r.hasta)
  if (!b) return null
  const anterior = lista.filter(r => r.desde < b.desde && r !== b).at(-1) || null
  const [[pos]] = await pool.query(`SELECT lat, lng, precision_m, TIMESTAMPDIFF(MINUTE, updated_at, NOW()) AS hace FROM ubicacion_tecnicos WHERE tecnico_id = ?`, [b.tecnico_id])
  const p = pos && pos.hace <= 15 && pos.precision_m <= 1000 ? coordenada(pos.lat, pos.lng) : null
  const destino = lugar(zonas, b), casa = coordenada(b.lat, b.lng)
  const desde = p ? { punto: p, exacto: true } : anterior ? lugar(zonas, anterior) : b.zona_base_id ? lugar(zonas, { zonaId: b.zona_base_id }) : null
  // Para saber cuándo salir vale el tránsito de esa hora, no el de ahora
  const tarda = (m) => (desde ? minutosViaje({ ...cfg, viajes: true }, desde, destino, m) : 25)
  const viaje = tarda(Math.max(min, b.desde - 45))
  const dist = p && casa ? distanciaM(p, casa) : null
  const en_curso = lista.find(r => r.llego && !terminado(r)) || null
  return { b, anterior, en_curso, viaje, dist, salir: Math.max(b.desde - viaje - cfg.antes, 0), llega: min + tarda(min) }
}

const fila = async (b, fecha) => (await pool.query(`SELECT * FROM viajes_tecnico WHERE tecnico_id = ? AND tipo = ? AND ref_id = ? AND fecha = ?`, [b.tecnico_id, b.tipo, b.ref_id, fecha]))[0][0] || null
const poner = (id, x) => pool.query(`UPDATE viajes_tecnico SET ? WHERE id = ?`, [x, id])
// Pasa de un estado a otro una sola vez, aunque haya dos procesos mirando
const pasar = async (id, x, si) => (await pool.query(`UPDATE viajes_tecnico SET ? WHERE id = ? AND ${si}`, [x, id]))[0].affectedRows > 0

async function crear(b, fecha, estado, x = {}) {
  const [r] = await pool.query(`INSERT IGNORE INTO viajes_tecnico SET ?`, [{ tecnico_id: b.tecnico_id, tipo: b.tipo, ref_id: b.ref_id, fecha, estado, ...x }])
  return r.affectedRows > 0
}

// ── Cada dos minutos: ¿alguien tiene que salir, o no está yendo? ─────────────
export async function vigilarSalidas(reloj = ahora()) {
  const { fecha, min } = reloj, cfg = await configAgenda()
  if (!cfg.avisarSalida) return 0
  const zonas = await cargarZonas()
  let n = 0
  const preguntar = async (b, v, titulo, texto) => {
    if (!(await pasar(v.id, { pregunta_min: min, admin_avisado: 0, motivo: null }, 'pregunta_min IS NULL'))) return
    n++; await notificar(b.tecnico_id, titulo, texto, 'salida', b.ref_id).catch(() => {})
  }
  for (const lista of (await delDia(fecha)).values()) {
    const x = await proximoDe(lista, cfg, zonas, min)
    if (!x) continue
    const { b } = x, v = await fila(b, fecha), donde = `"${b.lugar}" (${b.direccion})`

    if (!v) {
      if (min < x.salir) continue
      if (await crear(b, fecha, 'avisado', { aviso_min: min, salir_min: x.salir })) {
        n++
        await notificar(b.tecnico_id, min > x.salir + 10 ? 'Se te hace tarde' : 'Hora de salir',
          `A las ${aHora(b.desde)} tenés ${donde}. Son unos ${x.viaje} min.${x.en_curso ? ` Marcá la salida de "${x.en_curso.lugar}" y tocá` : ' Tocá'} "Estoy yendo".`, 'salida', b.ref_id).catch(() => {})
      }
      continue
    }

    // Preguntó y nadie contestó: que lo sepa administración
    if (v.pregunta_min != null && !v.motivo && !v.admin_avisado && min >= v.pregunta_min + 6) {
      if (await pasar(v.id, { admin_avisado: 1 }, 'admin_avisado = 0')) {
        n++; await notificarAdmins(v.estado === 'yendo' ? 'Un técnico no avanza' : 'Un técnico no salió', `${b.tecnico} ${v.estado === 'yendo' ? 'dijo que iba, pero no se acerca' : 'todavía no salió'} a ${donde}, a las ${aHora(b.desde)}. La app le preguntó y no contestó.`, b.tipo, b.ref_id).catch(() => {})
      }
    }

    if (v.estado === 'avisado') {
      if (v.pregunta_min == null && min >= Math.max(v.aviso_min, v.salir_min) + 7) await preguntar(b, v, '¿Qué pasó que no saliste?', `A las ${aHora(b.desde)} te esperan en ${donde}. Contanos con un toque.`)
    } else if (v.estado === 'yendo') {
      const quieto = min - Math.max(v.progreso_min ?? 0, v.yendo_min ?? 0), sinGps = min - Math.max(v.pos_min ?? 0, v.yendo_min ?? 0)
      const cerca = v.dist_m != null && v.dist_m <= cfg.radioLlegada + 150
      if (cerca) {
        if (min >= (v.cerca_min ?? min) + 4 && !v.llego_avisado && await pasar(v.id, { llego_avisado: 1 }, 'llego_avisado = 0')) { n++; await notificar(b.tecnico_id, '¿Ya llegaste?', `Marcá la llegada a "${b.lugar}".`, b.tipo, b.ref_id).catch(() => {}) }
      } else if (v.pregunta_min == null && sinGps >= 10) await preguntar(b, v, 'No vemos tu ubicación', `Abrí la app un momento: vas a ${donde}, a las ${aHora(b.desde)}.`)
      else if (v.pregunta_min == null && quieto >= 10) await preguntar(b, v, '¿Todo bien?', `No te estás acercando a ${donde}. ¿Qué pasa?`)
    }

    // ¿Llega a horario? Solo se dice cuando se sabe dónde está
    if (['yendo', 'avisado'].includes(v.estado) && !v.tarde_avisado && x.dist != null && x.dist > cfg.radioLlegada + 150 && x.llega > b.desde + 10 && await pasar(v.id, { tarde_avisado: 1 }, 'tarde_avisado = 0')) {
      n++
      await notificarAdmins('Va a llegar tarde', `${b.tecnico} llegaría a ${donde} cerca de las ${cinco(x.llega)}. El turno es a las ${aHora(b.desde)}.${v.motivo ? ` Motivo: ${MOTIVOS[v.motivo] || v.motivo}.` : ''}`, b.tipo, b.ref_id).catch(() => {})
      if (v.estado === 'yendo') await notificar(b.user_id, 'El técnico viene demorado', `${b.tecnico} llegaría cerca de las ${cinco(x.llega)}. Disculpá la demora.`, b.tipo, b.ref_id).catch(() => {})
    }
  }
  return n
}

// Cada posición que manda el teléfono: ¿se acerca? Devuelve si hay viaje en curso
export async function avanceViaje(tecnicoId, punto, reloj = ahora()) {
  const { fecha, min } = reloj
  const [[v]] = await pool.query(
    `SELECT x.*, p.lat, p.lng FROM viajes_tecnico x LEFT JOIN visitas_tecnicas vi ON x.tipo = 'visita' AND vi.id = x.ref_id LEFT JOIN trabajos_cliente t ON x.tipo = 'trabajo' AND t.id = x.ref_id
     LEFT JOIN propiedades p ON p.id = COALESCE(vi.propiedad_id, t.propiedad_id)
     WHERE x.tecnico_id = ? AND x.fecha = ? AND x.estado = 'yendo' ORDER BY x.id DESC LIMIT 1`, [tecnicoId, fecha])
  if (!v) return false
  const casa = coordenada(v.lat, v.lng), x = { pos_min: min }
  if (casa) {
    const { radioLlegada } = await configAgenda(), dist = distanciaM(punto, casa)
    x.dist_m = dist
    if (dist <= radioLlegada + 150) x.cerca_min = v.cerca_min ?? min
    // Avanzó de verdad (no es el GPS que baila): vuelve a contar y se olvida la pregunta
    if (v.min_dist_m == null || dist < v.min_dist_m - 150) Object.assign(x, { min_dist_m: dist, progreso_min: min, ...(v.min_dist_m == null ? {} : { pregunta_min: null, motivo: null }) })
  } else x.progreso_min = min          // la casa no está en el mapa: no se puede medir
  await poner(v.id, x)
  return true
}
export const cerrarViaje = (tecnicoId, tipo, refId, fecha = ahora().fecha) => pool.query(`UPDATE viajes_tecnico SET estado = 'llego', pregunta_min = NULL WHERE tecnico_id = ? AND tipo = ? AND ref_id = ? AND fecha = ?`, [tecnicoId, tipo, refId, fecha])

// ── Lo que ve y toca el técnico ───────────────────────────────────────────────
export async function proximo(tecnicoId, reloj = ahora()) {
  const { fecha, min } = reloj, cfg = await configAgenda()
  const lista = (await delDia(fecha, tecnicoId)).get(tecnicoId) || []
  const x = await proximoDe(lista, cfg, await cargarZonas(), min)
  if (!x) return null
  const { b } = x, v = await fila(b, fecha)
  return {
    tipo: b.tipo, ref_id: b.ref_id, titulo: b.titulo, lugar: b.lugar, direccion: b.direccion, referencia: b.referencia, telefono: b.telefono_final || b.telefono,
    lat: b.lat == null ? null : Number(b.lat), lng: b.lng == null ? null : Number(b.lng), hora: aHora(b.desde), hasta: aHora(b.hasta), viaje_min: x.viaje, salir: aHora(x.salir), falta_min: x.salir - min,
    estado: v?.estado || null, llega: cinco(x.llega), tarde: x.llega > b.desde + 10, dist_m: x.dist, pregunta: v?.pregunta_min != null && !v.motivo, motivo: v?.motivo || null,
    en_curso: x.en_curso ? { tipo: x.en_curso.tipo, ref_id: x.en_curso.ref_id, lugar: x.en_curso.lugar } : null,
  }
}

async function mio(tecnicoId, tipo, refId, reloj) {
  return ((await delDia(reloj.fecha, tecnicoId)).get(tecnicoId) || []).find(r => r.tipo === tipo && r.ref_id === Number(refId)) || null
}

// "Estoy yendo": con esto el cliente sabe que va en camino
export async function confirmarSalida(tecnicoId, { tipo, ref_id, lat, lng }, reloj = ahora()) {
  const b = await mio(tecnicoId, tipo, ref_id, reloj)
  if (!b || terminado(b)) throw Object.assign(new Error('Ese trabajo no es de hoy o ya no está pendiente'), { status: 404 })
  if (b.llego) throw Object.assign(new Error('Ya marcaste la llegada'), { status: 409 })
  const { fecha, min } = reloj, p = coordenada(lat, lng), casa = coordenada(b.lat, b.lng), cfg = await configAgenda(), zonas = await cargarZonas()
  // Uno a la vez: si iba a otro lado, ese viaje queda en pausa
  await pool.query(`UPDATE viajes_tecnico SET estado = 'avisado', pregunta_min = NULL WHERE tecnico_id = ? AND fecha = ? AND estado = 'yendo' AND NOT (tipo = ? AND ref_id = ?)`, [tecnicoId, fecha, tipo, b.ref_id])
  await crear(b, fecha, 'avisado', { aviso_min: min, salir_min: min })
  const v = await fila(b, fecha), dist = p && casa ? distanciaM(p, casa) : null
  const nuevo = await pasar(v.id, { estado: 'yendo', yendo_min: min, progreso_min: min, pos_min: p ? min : null, dist_m: dist, min_dist_m: dist, pregunta_min: null, motivo: null, admin_avisado: 0 }, `estado <> 'yendo'`)
  const viaje = p ? minutosViaje({ ...cfg, viajes: true }, { punto: p, exacto: true }, lugar(zonas, b), min) : null
  if (nuevo && !v.cliente_avisado && await pasar(v.id, { cliente_avisado: 1 }, 'cliente_avisado = 0')) {
    await notificar(b.user_id, 'El técnico está en camino', `${b.tecnico} va para "${b.lugar}"${viaje ? `. Llega cerca de las ${cinco(Math.max(min + viaje, 0))}` : ''}.`, tipo, b.ref_id).catch(() => {})
  }
  return { ok: true, llega: viaje ? cinco(min + viaje) : null }
}

export async function responderMotivo(tecnicoId, { tipo, ref_id, motivo, texto }, reloj = ahora()) {
  if (!MOTIVOS[motivo]) throw Object.assign(new Error('Elegí un motivo'), { status: 400 })
  const b = await mio(tecnicoId, tipo, ref_id, reloj)
  const v = b && await fila(b, reloj.fecha)
  if (!v) throw Object.assign(new Error('No encontrado'), { status: 404 })
  const detalle = String(texto || '').trim().slice(0, 200)
  // Se le da un rato más antes de volver a preguntar
  await poner(v.id, { motivo, motivo_texto: detalle || null, admin_avisado: 1, ...(v.estado === 'yendo' ? { progreso_min: reloj.min, pos_min: reloj.min } : { salir_min: reloj.min + (motivo === 'salgo' ? 0 : 8), aviso_min: reloj.min }) })
  if (motivo !== 'salgo') await notificarAdmins(motivo === 'no_puedo' ? 'Un técnico no puede ir' : 'Aviso de un técnico', `${b.tecnico}, por "${b.lugar}" de las ${aHora(b.desde)}: ${MOTIVOS[motivo]}${detalle ? `. "${detalle}"` : ''}.${motivo === 'no_puedo' ? ' Hay que cambiar el técnico o el turno.' : ''}`, b.tipo, b.ref_id)
  return { ok: true }
}
// Contestó hace rato y sigue igual: se vuelve a preguntar
export const olvidarRespuestas = ({ fecha, min } = ahora()) => pool.query(`UPDATE viajes_tecnico SET pregunta_min = NULL, motivo = NULL WHERE fecha = ? AND motivo IS NOT NULL AND motivo <> 'no_puedo' AND estado IN ('avisado', 'yendo') AND pregunta_min IS NOT NULL AND GREATEST(COALESCE(progreso_min, 0), COALESCE(aviso_min, 0)) + 10 <= ?`, [fecha, min])

// Para el mapa de administración
export async function viajesDeHoy(fecha = ahora().fecha) {
  const [rows] = await pool.query(`SELECT tipo, ref_id, estado, yendo_min, dist_m, motivo, motivo_texto, pregunta_min FROM viajes_tecnico WHERE fecha = ?`, [fecha])
  return rows.map(r => ({ tipo: r.tipo, ref_id: r.ref_id, estado: r.estado, desde: r.yendo_min == null ? null : aHora(r.yendo_min), dist_m: r.dist_m, motivo: r.motivo ? [MOTIVOS[r.motivo], r.motivo_texto].filter(Boolean).join(': ') : null, sin_respuesta: r.pregunta_min != null && !r.motivo }))
}
