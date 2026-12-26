// src/controllers/firmaSelloController.js
// Firma y sello de la cuenta: cada uno carga los suyos una sola vez y salen en
// lo que hace. Se dibujan en el teléfono, se importan o se arman en la app, y
// se guardan como imagen en data URI (PNG o SVG).
// Los del admin general son también los de la empresa: firman los certificados.
import pool from '../utils/db.js'
import { aligerar } from '../utils/firmas.js'

const TIPOS = ['firma', 'sello']
const MAX_BYTES = 2.8 * 1024 * 1024 // lo que entra en el pedido; se guarda achicado

function imagenValida(imagen) {
  if (typeof imagen !== 'string') return false
  if (imagen.length > MAX_BYTES) return false
  return /^data:image\/(png|jpeg|jpg|webp|svg\+xml)[;,][^"'<>\s]+$/i.test(imagen)
}
const tipoDe = (req) => { const t = String(req.params.tipo || '').toLowerCase(); return TIPOS.includes(t) ? t : null }

// La de la empresa la maneja quien la cargó. Otro admin general solo la
// reemplaza si no hay ninguna o si esa persona ya no está
async function esDeLaEmpresa(user, tipo) {
  if (user.rol !== 'superadmin') return false
  const [[f]] = await pool.execute(
    `SELECT fs.actualizado_por AS de, u.activo, u.rol FROM firma_sello fs LEFT JOIN users u ON u.id = fs.actualizado_por WHERE fs.tipo = ?`, [tipo])
  return !f || !f.de || f.de === user.id || !f.activo || f.rol !== 'superadmin'
}

// GET /api/firma-sello — lo que tiene cargado esta cuenta
export async function getFirmaSello(req, res) {
  const [rows] = await pool.execute(`SELECT tipo, imagen, aclaracion, cargo, updated_at FROM firmas_cuenta WHERE user_id = ?`, [req.user.id])
  const out = { firma: null, sello: null, empresa: req.user.rol === 'superadmin' && await esDeLaEmpresa(req.user, 'firma') }
  rows.forEach(r => { out[r.tipo] = r })
  res.json(out)
}

// PUT /api/firma-sello/:tipo { imagen, aclaracion?, cargo? }
export async function guardarFirmaSello(req, res) {
  const tipo = tipoDe(req)
  if (!tipo) return res.status(400).json({ error: 'Tipo inválido (firma o sello)' })
  const { imagen, aclaracion, cargo } = req.body
  if (!imagenValida(imagen)) {
    return res.status(400).json({ error: 'La imagen no es válida o es demasiado grande (máximo 2 MB)' })
  }
  const datos = [await aligerar(imagen), aclaracion ? String(aclaracion).trim().slice(0, 150) : null, cargo ? String(cargo).trim().slice(0, 100) : null]
  await pool.execute(
    `INSERT INTO firmas_cuenta (user_id, tipo, imagen, aclaracion, cargo) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE imagen = VALUES(imagen), aclaracion = VALUES(aclaracion), cargo = VALUES(cargo)`, [req.user.id, tipo, ...datos])
  if (await esDeLaEmpresa(req.user, tipo)) {
    await pool.execute(
      `INSERT INTO firma_sello (tipo, imagen, aclaracion, cargo, actualizado_por) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE imagen = VALUES(imagen), aclaracion = VALUES(aclaracion), cargo = VALUES(cargo), actualizado_por = VALUES(actualizado_por)`,
      [tipo, ...datos, req.user.id])
  }
  res.json({ ok: true })
}

// DELETE /api/firma-sello/:tipo — lo ya firmado no cambia
export async function borrarFirmaSello(req, res) {
  const tipo = tipoDe(req)
  if (!tipo) return res.status(400).json({ error: 'Tipo inválido' })
  await pool.execute(`DELETE FROM firmas_cuenta WHERE user_id = ? AND tipo = ?`, [req.user.id, tipo])
  await pool.execute(`DELETE FROM firma_sello WHERE tipo = ? AND actualizado_por = ?`, [tipo, req.user.id])
  res.json({ ok: true })
}

// La de la empresa, para los certificados (lo usa trabajosController)
export async function leerFirmaSello() {
  try {
    const [rows] = await pool.execute(`SELECT tipo, imagen, aclaracion, cargo FROM firma_sello`)
    const out = { firma: null, sello: null }
    rows.forEach(r => { out[r.tipo] = r })
    return out
  } catch {
    return { firma: null, sello: null }
  }
}
