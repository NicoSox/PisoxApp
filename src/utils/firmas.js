// src/utils/firmas.js
// Firma y sello de cada cuenta del equipo: se cargan UNA vez y salen solos en
// los documentos que esa persona hace (planos y presupuestos). Al firmar se
// guarda una copia: si después cambia su firma, lo ya entregado no se altera.
// La del admin general es, además, la de la empresa (certificados).
import crypto from 'crypto'
import sharp from 'sharp'
import pool from './db.js'

export async function firmaDeCuenta(userId) {
  if (!userId) return null
  const [rows] = await pool.query(
    `SELECT f.tipo, f.imagen, f.aclaracion, f.cargo, f.updated_at, u.nombre FROM firmas_cuenta f JOIN users u ON u.id = f.user_id WHERE f.user_id = ?`, [userId])
  if (!rows.length) return null
  const de = (t) => rows.find(r => r.tipo === t), firma = de('firma'), sello = de('sello')
  return { firma: firma?.imagen || null, sello: sello?.imagen || null, nombre: firma?.aclaracion || rows[0].nombre, cargo: firma?.cargo || null }
}

/**
 * Un sello importado puede pesar 2 MB: se achica al guardarlo (queda en unos
 * 20-40 KB, con el fondo transparente). Lo dibujado es texto y pesa nada.
 */
export async function aligerar(imagen) {
  const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(imagen)
  if (!m || imagen.length < 40000) return imagen
  try {
    const b = await sharp(Buffer.from(m[2], 'base64'), { limitInputPixels: 40e6 }).rotate().resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80, alphaQuality: 90, effort: 5 }).toBuffer()
    const nueva = `data:image/webp;base64,${b.toString('base64')}`
    return nueva.length < imagen.length ? nueva : imagen
  } catch { throw Object.assign(new Error('Esa imagen no se puede leer, probá con otra'), { status: 400 }) }
}

// La misma firma sale en cientos de documentos: la imagen se guarda una vez y
// cada documento apunta a ella
async function guardarImagen(imagen) {
  if (!imagen) return null
  const hash = crypto.createHash('sha1').update(imagen).digest('hex')
  await pool.query(`INSERT IGNORE INTO firmas_imagenes (hash, imagen) VALUES (?, ?)`, [hash, imagen])
  return hash
}

/** Deja asentado quién hizo el documento, con su firma y sello de ese momento */
export async function firmarDocumento(tipo, refId, userId) {
  const f = await firmaDeCuenta(userId)
  await pool.query(
    `INSERT INTO firmas_documento (tipo, ref_id, user_id, nombre, cargo, firma, sello, firmado_el) VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), nombre = VALUES(nombre), cargo = VALUES(cargo), firma = VALUES(firma), sello = VALUES(sello), firmado_el = VALUES(firmado_el)`,
    [tipo, refId, userId, f?.nombre || null, f?.cargo || null, await guardarImagen(f?.firma), await guardarImagen(f?.sello)])
}

/**
 * La firma de un documento. Si quien lo hizo todavía no la tenía cargada, sale
 * apenas la cargue: no hay que volver a entrar a cada plano.
 */
export async function firmaDeDocumento(tipo, refId, autorId = null) {
  const [[d]] = await pool.query(
    `SELECT d.user_id, d.nombre, d.cargo, f.imagen AS firma, s.imagen AS sello, DATE_FORMAT(DATE_SUB(d.firmado_el, INTERVAL 3 HOUR), '%Y-%m-%d') AS fecha
     FROM firmas_documento d LEFT JOIN firmas_imagenes f ON f.hash = d.firma LEFT JOIN firmas_imagenes s ON s.hash = d.sello WHERE d.tipo = ? AND d.ref_id = ?`, [tipo, refId])
  if (d && (d.firma || d.sello)) { const { user_id, ...r } = d; return r }
  const f = await firmaDeCuenta(d?.user_id || autorId)
  return f ? { ...f, fecha: d?.fecha || null } : null
}
