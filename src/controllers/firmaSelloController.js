// src/controllers/firmaSelloController.js
// Firma y sello con los que se firman los certificados de garantía.
// Solo el admin general (rol superadmin) los carga o cambia desde la app:
// la firma se dibuja en el teléfono y el sello se importa como imagen o se
// arma en la app. Se guardan como imagen en data URI (PNG o SVG).
import pool from '../utils/db.js'

const TIPOS = ['firma', 'sello']
const MAX_BYTES = 2 * 1024 * 1024 // ~2 MB de texto por imagen

function imagenValida(imagen) {
  if (typeof imagen !== 'string') return false
  if (imagen.length > MAX_BYTES) return false
  return /^data:image\/(png|jpeg|jpg|webp|svg\+xml)[;,]/i.test(imagen)
}

// GET /api/firma-sello — estado (y las imágenes) para la pantalla del admin general
export async function getFirmaSello(_req, res) {
  const [rows] = await pool.execute(
    `SELECT fs.tipo, fs.imagen, fs.aclaracion, fs.cargo, fs.updated_at, u.nombre AS actualizado_por_nombre
     FROM firma_sello fs LEFT JOIN users u ON u.id = fs.actualizado_por`
  )
  const out = { firma: null, sello: null }
  rows.forEach(r => { out[r.tipo] = r })
  res.json(out)
}

// PUT /api/firma-sello/:tipo { imagen, aclaracion?, cargo? }
export async function guardarFirmaSello(req, res) {
  const tipo = String(req.params.tipo || '').toLowerCase()
  if (!TIPOS.includes(tipo)) return res.status(400).json({ error: 'Tipo inválido (firma o sello)' })
  const { imagen, aclaracion, cargo } = req.body
  if (!imagenValida(imagen)) {
    return res.status(400).json({ error: 'La imagen no es válida o es demasiado grande (máximo 2 MB)' })
  }

  await pool.execute(
    `INSERT INTO firma_sello (tipo, imagen, aclaracion, cargo, actualizado_por)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE imagen = VALUES(imagen), aclaracion = VALUES(aclaracion),
       cargo = VALUES(cargo), actualizado_por = VALUES(actualizado_por)`,
    [
      tipo, imagen,
      aclaracion ? String(aclaracion).trim().slice(0, 150) : null,
      cargo ? String(cargo).trim().slice(0, 100) : null,
      req.user.id,
    ]
  )
  res.json({ ok: true })
}

// DELETE /api/firma-sello/:tipo
export async function borrarFirmaSello(req, res) {
  const tipo = String(req.params.tipo || '').toLowerCase()
  if (!TIPOS.includes(tipo)) return res.status(400).json({ error: 'Tipo inválido' })
  await pool.execute(`DELETE FROM firma_sello WHERE tipo = ?`, [tipo])
  res.json({ ok: true })
}

// Para los certificados (lo usa trabajosController)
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
