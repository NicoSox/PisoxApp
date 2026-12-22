// src/utils/garantia.js
// Cálculo de garantías con fechas LOCALES (sin pasar por UTC: new Date('YYYY-MM-DD')
// se corre un día en Argentina) y helpers compartidos por los controllers.

export const DIAS_POR_VENCER = 30

// 'YYYY-MM-DD' (o Date / ISO) → 'YYYY-MM-DD'
export function soloFecha(valor) {
  if (!valor) return null
  if (valor instanceof Date) {
    const y = valor.getUTCFullYear()
    const m = String(valor.getUTCMonth() + 1).padStart(2, '0')
    const d = String(valor.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  return String(valor).slice(0, 10)
}

function partes(fechaStr) {
  const [y, m, d] = fechaStr.split('-').map(Number)
  return { y, m, d }
}

export function hoyLocal() {
  // Hora de Argentina sin depender de la zona del servidor
  const ahora = new Date(Date.now() - 3 * 60 * 60 * 1000)
  return soloFecha(ahora)
}

// fecha + N meses, ajustando fin de mes (31/01 + 1 mes = 28/02 o 29/02)
export function sumarMeses(fechaStr, meses) {
  const { y, m, d } = partes(soloFecha(fechaStr))
  const totalMeses = (y * 12 + (m - 1)) + Number(meses || 0)
  const ny = Math.floor(totalMeses / 12)
  const nm = totalMeses % 12
  const ultimoDia = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate()
  const nd = Math.min(d, ultimoDia)
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(nd).padStart(2, '0')}`
}

function diasEntre(desdeStr, hastaStr) {
  const a = partes(desdeStr)
  const b = partes(hastaStr)
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000)
}

/**
 * Estado de la garantía de un trabajo:
 *   sin_garantia | pendiente (todavía no terminado) | vigente | por_vencer | vencida
 */
export function estadoGarantia(trabajo) {
  const meses = Number(trabajo.garantia_meses || 0)
  const hasta = soloFecha(trabajo.garantia_hasta)
  if (!hasta) {
    if (meses > 0 && trabajo.estado !== 'completado') {
      return { garantia_estado: 'pendiente', dias_restantes: null }
    }
    return { garantia_estado: 'sin_garantia', dias_restantes: null }
  }
  const dias = diasEntre(hoyLocal(), hasta)
  if (dias < 0) return { garantia_estado: 'vencida', dias_restantes: dias }
  if (dias <= DIAS_POR_VENCER) return { garantia_estado: 'por_vencer', dias_restantes: dias }
  return { garantia_estado: 'vigente', dias_restantes: dias }
}

// Columnas JSON: mysql2 a veces ya las devuelve parseadas, a veces como texto,
// y algunos registros viejos guardaron una URL suelta.
export function jsonArray(valor) {
  if (!valor) return []
  if (Array.isArray(valor)) return valor
  if (typeof valor === 'object') return [valor]
  try {
    const p = JSON.parse(valor)
    return Array.isArray(p) ? p : [p]
  } catch {
    return [valor]
  }
}

// Agrega garantía calculada y normaliza fechas/fotos de un trabajo
export function prepararTrabajo(row) {
  if (!row) return row
  row.fotos_adicionales = jsonArray(row.fotos_adicionales)
  row.fecha_inicio = soloFecha(row.fecha_inicio)
  row.fecha_fin = soloFecha(row.fecha_fin)
  row.garantia_hasta = soloFecha(row.garantia_hasta)
  Object.assign(row, estadoGarantia(row))
  row.en_garantia = ['vigente', 'por_vencer'].includes(row.garantia_estado)
  return row
}

const ROLES_STAFF = ['admin', 'superadmin', 'tecnico', 'relevador']
export const esStaff = (user) => ROLES_STAFF.includes(user?.rol)
export const esAdmin = (user) => ['admin', 'superadmin'].includes(user?.rol)

/**
 * Trae la propiedad y verifica que el usuario pueda verla:
 * el cliente dueño o cualquiera del equipo. Devuelve null si no corresponde.
 */
export async function propiedadAccesible(pool, propiedadId, user) {
  if (!propiedadId) return null
  const [[prop]] = await pool.execute(
    `SELECT p.*, c.user_id, c.id AS cliente_id
     FROM propiedades p JOIN clientes c ON c.id = p.cliente_id
     WHERE p.id = ?`,
    [propiedadId]
  )
  if (!prop) return null
  if (esStaff(user) || prop.user_id === user.id) return prop
  return null
}
