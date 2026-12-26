// src/utils/recordatorios.js
// El día anterior (desde las 18) le recuerda al cliente y al técnico lo que
// tienen agendado. Corre solo dentro del servidor, sin nada extra que pagar.
// Cada bloque se avisa una sola vez (agenda_bloques.avisado).
import pool from './db.js'
import { ahora, sumarDias, aHora, configAgenda } from './agenda.js'
import { cargarZonas, lugar, minutosViaje } from './viajes.js'
import { vigilarSalidas, olvidarRespuestas } from './salidas.js'
import { resumenManana, cierreDelDia } from './vencimientos.js'
import { vigilarReasignaciones } from './reasignar.js'
import { vigilarMantenimientos } from './mantenimiento.js'
import { vigilarRespaldo } from './respaldo.js'
import { avisarFeriadosMeli } from './meliMovidos.js'
import { repasarEquipos, junta } from './equipo.js'
import { avisarSueldos } from './sueldos.js'
import { vigilarFirmas } from './conformidad.js'
import { olvidarPedidos } from '../middlewares/unaVez.js'
import { olvidarCambios } from '../middlewares/auditoria.js'
import { notificar, notificarAdmins } from '../services/pushService.js'

export async function enviarRecordatorios(forzar = false) {
  const { fecha, min } = ahora()
  if (!forzar && (min < 18 * 60 || min > 21 * 60 + 30)) return 0
  const manana = sumarDias(fecha, 1)
  const [rows] = await pool.query(
    `SELECT b.id, b.tipo, b.ref_id, b.tecnico_id, b.desde, u.nombre AS tecnico, p.nombre AS lugar, p.direccion, c.user_id,
            (SELECT GROUP_CONCAT(CONCAT(e.user_id, '|', ue.nombre) ORDER BY ue.nombre SEPARATOR '\n') FROM equipo_trabajo e JOIN users ue ON ue.id = e.user_id WHERE e.tipo = b.tipo AND e.ref_id = b.ref_id AND e.acompana = 1) AS van
     FROM agenda_bloques b JOIN users u ON u.id = b.tecnico_id
     LEFT JOIN visitas_tecnicas v ON b.tipo = 'visita' AND v.id = b.ref_id
     LEFT JOIN trabajos_cliente t ON b.tipo = 'trabajo' AND t.id = b.ref_id
     JOIN propiedades p ON p.id = COALESCE(v.propiedad_id, t.propiedad_id)
     JOIN clientes c ON c.id = p.cliente_id
     WHERE b.fecha = ? AND b.avisado = 0 AND b.tecnico_id = COALESCE(v.tecnico_asignado_id, t.tecnico_id) ORDER BY b.desde`, [manana])
  const vistos = new Set()
  let n = 0
  for (const r of rows) {
    // Se marca antes de avisar: si hay dos procesos, avisa uno solo
    const [m] = await pool.query(`UPDATE agenda_bloques SET avisado = 1 WHERE id = ? AND avisado = 0`, [r.id])
    const k = `${r.tipo}${r.ref_id}`
    if (!m.affectedRows || vistos.has(k)) continue
    vistos.add(k); n++
    const que = r.tipo === 'visita' ? 'la visita' : 'el trabajo', con = r.van ? r.van.split('\n').map(x => [Number(x.split('|')[0]), x.slice(x.indexOf('|') + 1)]) : []
    await notificar(r.user_id, 'Te esperamos mañana', `Mañana a las ${aHora(r.desde)} ${con.length ? 'van' : 'va'} ${junta([r.tecnico, ...con.map(x => x[1])])} a "${r.lugar}" por ${que}.`, r.tipo, r.ref_id).catch(() => {})
    await notificar(r.tecnico_id, 'Mañana tenés trabajo', `${aHora(r.desde)} · ${r.lugar} (${r.direccion}).${con.length ? ` Vas con ${junta(con.map(x => x[1]))}.` : ''}`, r.tipo, r.ref_id).catch(() => {})
    for (const [id] of con) await notificar(id, 'Mañana tenés trabajo', `${aHora(r.desde)} · ${r.lugar} (${r.direccion}). Vas con ${junta([r.tecnico, ...con.filter(x => x[0] !== id).map(x => x[1])])}.`, r.tipo, r.ref_id).catch(() => {})
  }
  return n
}

// Si alguien sigue en una casa y ya no llega a tiempo a la siguiente, se avisa
// a administración y al técnico (una vez). Solo cuando marcó la llegada: sin
// eso no se puede saber dónde está.
export async function avisarDemoras(reloj = ahora()) {
  const { fecha, min } = reloj, cfg = await configAgenda()
  if (!cfg.viajes) return 0
  const [rows] = await pool.query(
    `SELECT b.id, b.tecnico_id, b.desde, b.tipo, b.ref_id, b.demora_avisada, u.nombre AS tecnico, p.id AS propiedadId, p.nombre AS lugar, p.lat, p.lng, p.zona_id AS zonaId, COALESCE(v.estado, t.estado) AS estado,
            (SELECT COUNT(*) FROM marcas_tecnico m WHERE m.tipo = b.tipo AND m.ref_id = b.ref_id AND m.fecha = b.fecha AND m.evento = 'llegada') AS llego,
            (SELECT COUNT(*) FROM marcas_tecnico m WHERE m.tipo = b.tipo AND m.ref_id = b.ref_id AND m.fecha = b.fecha AND m.evento = 'salida') AS salio
     FROM agenda_bloques b JOIN users u ON u.id = b.tecnico_id
     LEFT JOIN visitas_tecnicas v ON b.tipo = 'visita' AND v.id = b.ref_id LEFT JOIN trabajos_cliente t ON b.tipo = 'trabajo' AND t.id = b.ref_id
     JOIN propiedades p ON p.id = COALESCE(v.propiedad_id, t.propiedad_id)
     WHERE b.fecha = ? AND b.tecnico_id = COALESCE(v.tecnico_asignado_id, t.tecnico_id) ORDER BY b.tecnico_id, b.desde`, [fecha])
  const zonas = await cargarZonas(), listo = (r) => r.salio > 0 || ['realizada', 'completado', 'cancelada', 'cancelado'].includes(r.estado)
  let n = 0
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i], b = rows[i + 1]
    if (a.tecnico_id !== b.tecnico_id || (a.tipo === b.tipo && a.ref_id === b.ref_id) || !a.llego || listo(a) || listo(b) || b.llego || b.demora_avisada) continue
    const llega = min + minutosViaje(cfg, lugar(zonas, a), lugar(zonas, b), min)
    if (llega <= b.desde + 10) continue
    const [m] = await pool.query(`UPDATE agenda_bloques SET demora_avisada = 1 WHERE id = ? AND demora_avisada = 0`, [b.id])
    if (!m.affectedRows) continue
    n++
    await notificarAdmins('Viene demorado', `${b.tecnico} sigue en "${a.lugar}" y a las ${aHora(b.desde)} tiene "${b.lugar}". Llegaría cerca de las ${aHora(Math.min(Math.ceil(llega / 5) * 5, 1439))}. Avisale al cliente o cambiá el técnico.`, b.tipo, b.ref_id).catch(() => {})
    await notificar(b.tecnico_id, 'Se te hace tarde', `A las ${aHora(b.desde)} tenés "${b.lugar}". Si ya terminaste en "${a.lugar}", marcá la salida.`, b.tipo, b.ref_id).catch(() => {})
  }
  return n
}

export function iniciarRecordatorios() {
  // Cada dos minutos: a quién le toca salir, y quién no está yendo
  const v = setInterval(() => olvidarRespuestas().then(() => vigilarSalidas()).catch(e => console.error('[salidas]', e.message)), 2 * 60 * 1000)
  v.unref?.()
  const ra = setInterval(() => vigilarReasignaciones().catch(e => console.error('[reasignar]', e.message)), 5 * 60 * 1000)
  ra.unref?.()
  const d = setInterval(() => avisarDemoras().catch(e => console.error('[demoras]', e.message)), 5 * 60 * 1000)
  d.unref?.()
  const ve = setInterval(() => resumenManana().then(() => cierreDelDia()).catch(e => console.error('[vencimientos]', e.message)), 10 * 60 * 1000)
  ve.unref?.()
  const ma = setInterval(() => vigilarMantenimientos().then(() => olvidarPedidos()).then(() => olvidarCambios()).catch(e => console.error('[mantenimiento]', e.message)), 30 * 60 * 1000)
  ma.unref?.()
  const fm = setInterval(() => avisarFeriadosMeli().catch(e => console.error('[meli]', e.message)), 30 * 60 * 1000)
  fm.unref?.()
  const su = setInterval(() => avisarSueldos().catch(e => console.error('[sueldos]', e.message)), 30 * 60 * 1000)
  su.unref?.()
  const eq = setInterval(() => repasarEquipos().catch(e => console.error('[equipo]', e.message)), 10 * 60 * 1000)
  eq.unref?.()
  const fi = setInterval(() => vigilarFirmas().catch(e => console.error('[firma]', e.message)), 20 * 60 * 1000)
  fi.unref?.()
  const re = setInterval(() => vigilarRespaldo().catch(e => console.error('[respaldo]', e.message)), 30 * 60 * 1000)
  re.unref?.()
  const t = setInterval(() => enviarRecordatorios().catch(e => console.error('[recordatorios]', e.message)), 20 * 60 * 1000)
  t.unref?.()
}
