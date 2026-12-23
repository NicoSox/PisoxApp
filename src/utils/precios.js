// src/utils/precios.js
// ─────────────────────────────────────────────────────────────────────────────
// Lista de precios de la empresa (dic 2026). La carga superadmin. El relevador
// elige qué hay que hacer de esa lista, con cantidades, y con eso el
// presupuesto se arma solo. Los totales siempre se calculan acá, no en la app.
// ─────────────────────────────────────────────────────────────────────────────
import pool from './db.js'

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0 }
const plata = (n) => Math.round(n * 100) / 100

export function leerLista(v) {
  if (Array.isArray(v)) return v
  try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : [] } catch { return [] }
}

// Ítems del relevamiento, limpios. Sin precios: el relevador no los maneja.
export function limpiarItems(v) {
  return leerLista(v).slice(0, 100).map(i => ({
    precio_id: Number(i.precio_id) || null,
    clase: i.clase === 'material' ? 'material' : 'mano_obra',
    nombre: String(i.nombre || '').trim().slice(0, 150),
    unidad: String(i.unidad || 'unidad').trim().slice(0, 20),
    cantidad: num(i.cantidad) || 1,
    nota: String(i.nota || '').trim().slice(0, 200) || null,
  })).filter(i => i.nombre || i.precio_id)
}

async function preciosPorId(ids) {
  const limpios = [...new Set(ids.map(Number).filter(Boolean))]
  if (!limpios.length) return {}
  const [rows] = await pool.query(`SELECT id, clase, nombre, unidad, precio FROM lista_precios WHERE id IN (?)`, [limpios])
  return Object.fromEntries(rows.map(r => [r.id, r]))
}

// Relevamiento → renglones del presupuesto con el precio de la lista
export async function armarPresupuesto(items, { tipoTrabajoId, rubro, horas }) {
  const lista = await preciosPorId(items.map(i => i.precio_id))
  const mano_obra = [], materiales = []
  for (const i of items) {
    const p = lista[i.precio_id]
    const unidad = p?.unidad || i.unidad
    const renglon = {
      descripcion: `${p?.nombre || i.nombre}${unidad && unidad !== 'unidad' ? ` (${unidad})` : ''}${i.nota ? ` — ${i.nota}` : ''}`,
      cantidad: i.cantidad,
      precio_unitario: p ? Number(p.precio) : 0,
      precio_id: p?.id || null,
    }
    ;((p?.clase || i.clase) === 'material' ? materiales : mano_obra).push(renglon)
  }
  // Sin mano de obra detallada: las horas estimadas al precio por hora del rubro
  if (!mano_obra.length) {
    const [[hora]] = await pool.execute(
      `SELECT id, nombre, precio FROM lista_precios
       WHERE activo = 1 AND clase = 'mano_obra' AND unidad = 'hora' AND (tipo_trabajo_id = ? OR tipo_trabajo_id IS NULL)
       ORDER BY tipo_trabajo_id IS NULL, id LIMIT 1`, [tipoTrabajoId || null])
    mano_obra.push({
      descripcion: `${rubro || 'Mano de obra'} (hora)`, cantidad: num(horas) || 1,
      precio_unitario: hora ? Number(hora.precio) : 0, precio_id: hora?.id || null,
    })
  }
  const faltan = [...mano_obra, ...materiales].filter(r => !r.precio_unitario).length
  return { mano_obra, materiales, faltan }
}

export function calcularTotales({ mano_obra, materiales, incluir_materiales, iva_porcentaje }) {
  const suma = (l) => plata(l.reduce((s, i) => s + num(i.cantidad) * num(i.precio_unitario), 0))
  const subtotal_mano_obra = suma(mano_obra)
  const subtotal_materiales = incluir_materiales ? suma(materiales) : 0
  const base = subtotal_mano_obra + subtotal_materiales
  return { subtotal_mano_obra, subtotal_materiales, total: plata(base * (1 + num(iva_porcentaje) / 100)) }
}

// El admin (supervisor) no puede cambiar los precios de la lista: los
// renglones atados a la lista conservan el precio que ya tenía el presupuesto
// (o el actual, si es nuevo). Superadmin sí puede.
export async function respetarLista(user, renglones, previos = []) {
  const filas = leerLista(renglones).map(r => ({
    descripcion: String(r.descripcion || ''), cantidad: num(r.cantidad) || 1,
    precio_unitario: num(r.precio_unitario), precio_id: Number(r.precio_id) || null,
  }))
  if (user?.rol === 'superadmin') return filas
  const antes = Object.fromEntries(leerLista(previos).filter(p => p.precio_id && num(p.precio_unitario)).map(p => [p.precio_id, num(p.precio_unitario)]))
  const lista = await preciosPorId(filas.map(f => f.precio_id))
  return filas.map(f => {
    if (!f.precio_id) return f
    const fijo = antes[f.precio_id] ?? (lista[f.precio_id] ? Number(lista[f.precio_id].precio) : null)
    return fijo ? { ...f, precio_unitario: fijo } : f
  })
}

export async function configPresupuesto() {
  const [rows] = await pool.query(`SELECT clave, valor FROM configuracion WHERE clave IN ('presupuesto_iva','presupuesto_adelanto')`)
  const c = Object.fromEntries(rows.map(r => [r.clave, num(r.valor)]))
  return { iva: Math.min(c.presupuesto_iva || 0, 100), adelanto: Math.min(c.presupuesto_adelanto || 0, 100) }
}
