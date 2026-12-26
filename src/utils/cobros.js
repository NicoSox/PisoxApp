// src/utils/cobros.js — cuánto vale cada trabajo, cuánto se pagó y cuánto falta
import pool from './db.js'
import { ahora } from './agenda.js'

// Desde que el cliente aprueba se le puede cobrar
export const COBRABLE = ['aprobado', 'agendado', 'en_curso', 'reprogramar', 'completado']
export const MEDIOS = ['efectivo', 'transferencia', 'mercadopago', 'tarjeta', 'otro']
const n = (v) => Math.round((Number(v) || 0) * 100) / 100
export const pesos = (v) => `$${n(v).toLocaleString('es-AR', { minimumFractionDigits: Number.isInteger(n(v)) ? 0 : 2, maximumFractionDigits: 2 })}`

export const SQL_CUENTA = `
  SELECT t.id, t.titulo, t.estado, t.cliente_id, t.tecnico_id, t.cobro_cerrado, DATE_FORMAT(t.fecha_fin, '%Y-%m-%d') AS fecha_fin, DATE_FORMAT(t.fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
         COALESCE(t.precio, pr.total) AS total, t.precio IS NOT NULL AS precio_propio, pr.solicitar_adelanto, pr.porcentaje_adelanto,
         COALESCE((SELECT SUM(g.monto) FROM pagos g WHERE g.trabajo_id = t.id AND g.anulado_el IS NULL), 0) AS pagado,
         p.nombre AS lugar, p.direccion, u.id AS user_id, u.nombre AS cliente, COALESCE(cf.nombre, u.nombre) AS para, c.telefono
  FROM trabajos_cliente t JOIN clientes c ON c.id = t.cliente_id JOIN users u ON u.id = c.user_id JOIN propiedades p ON p.id = t.propiedad_id
  LEFT JOIN clientes_finales cf ON cf.id = p.cliente_final_id LEFT JOIN presupuestos pr ON pr.id = t.presupuesto_id`

export function armarCuenta(t) {
  const total = t.total == null ? null : n(t.total), pagado = n(t.pagado), cerrado = !!t.cobro_cerrado
  const sena = total && Number(t.solicitar_adelanto) ? n(total * Number(t.porcentaje_adelanto) / 100) : null
  return { ...t, total, pagado, cobro_cerrado: cerrado, precio_propio: !!t.precio_propio, saldo: total == null || cerrado ? 0 : Math.max(n(total - pagado), 0), sena, falta_sena: sena && !cerrado ? Math.max(n(sena - pagado), 0) : 0, cobrable: COBRABLE.includes(t.estado), sin_precio: total == null && !cerrado }
}
export async function cuentaDe(trabajoId) {
  const [[t]] = await pool.query(`${SQL_CUENTA} WHERE t.id = ?`, [Number(trabajoId) || 0])
  return t ? armarCuenta(t) : null
}
export async function pagosDe(trabajoId, todos = false) {
  const [l] = await pool.query(
    `SELECT g.id, g.monto, g.tipo, g.medio, g.nota, DATE_FORMAT(g.fecha, '%Y-%m-%d') AS fecha, u.nombre AS registro, g.anulado_el IS NOT NULL AS anulado, g.anulado_motivo
     FROM pagos g LEFT JOIN users u ON u.id = g.registrado_por WHERE g.trabajo_id = ? ${todos ? '' : 'AND g.anulado_el IS NULL'} ORDER BY g.fecha, g.id`, [trabajoId])
  return l.map(x => ({ ...x, monto: n(x.monto), anulado: !!x.anulado }))
}
export async function resumenCobros() {
  const hoy = ahora().fecha
  const [rows] = await pool.query(`${SQL_CUENTA} WHERE t.cobro_cerrado = 0 AND t.estado IN (?)`, [COBRABLE])
  const l = rows.map(armarCuenta).filter(t => t.saldo > 0 || t.sin_precio).map(t => ({ ...t, dias: t.estado === 'completado' && t.fecha_fin ? Math.max(Math.round((Date.parse(hoy) - Date.parse(t.fecha_fin)) / 864e5), 0) : null }))
  const [[m]] = await pool.query(`SELECT COALESCE(SUM(monto), 0) AS total, COUNT(*) AS cuantos FROM pagos WHERE anulado_el IS NULL AND fecha >= ? AND fecha < ? + INTERVAL 1 MONTH`, [`${hoy.slice(0, 7)}-01`, `${hoy.slice(0, 7)}-01`])
  const suma = (f) => n(l.filter(f).reduce((a, t) => a + t.saldo, 0))
  return {
    trabajos: l.sort((a, b) => (b.dias ?? -1) - (a.dias ?? -1) || b.saldo - a.saldo),
    deben: suma(t => t.estado === 'completado'), en_marcha: suma(t => t.estado !== 'completado'), cobrado_mes: n(m.total), pagos_mes: Number(m.cuantos),
  }
}
