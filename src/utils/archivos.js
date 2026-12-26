// src/utils/archivos.js
// ─────────────────────────────────────────────────────────────────────────────
// Fotos, planos y PDF (dic 2026).
//   1. Se optimizan al subir: giradas, a un tamaño cómodo para ver con zoom y
//      en WebP (pesan mucho menos sin que se note).
//   2. Se guardan en Google Drive (cuenta de la empresa), si está conectado.
//   3. En el servidor queda una copia por unos días para que abran rápido;
//      después se borra y, si alguien la pide, se trae de Drive.
// El enlace que ven las apps es siempre el mismo (/uploads/archivo). Sin Drive,
// o si Drive falla, todo sigue funcionando desde el disco: nunca se borra algo
// que no esté confirmado en Drive.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs/promises'
import path from 'path'
import sharp from 'sharp'
import pool from './db.js'
import { conectado, subirADrive, moverEnDrive, bajarDeDrive, borrarDeDrive } from './drive.js'

const DIR = path.resolve(process.env.UPLOAD_DIR || 'uploads')
const DIAS_LOCAL = Number(process.env.DRIVE_DIAS_LOCAL || 7)
const TOPE_LOCAL = Number(process.env.DRIVE_MAX_LOCAL_MB || 500) * 1024 * 1024   // entre copias y miniaturas, nunca más que esto
const NOMBRE = /^[\w.-]{3,120}$/
const TIPOS = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.pdf': 'application/pdf', '.bmp': 'image/bmp', '.tiff': 'image/tiff', '.tif': 'image/tiff' }
const mimeDe = (n) => TIPOS[path.extname(n).toLowerCase()] || 'application/octet-stream'

// Achica una imagen sin que pierda detalle. Devuelve el nombre final.
export async function optimizar(nombre, { lado = 2000, calidad = 82 } = {}) {
  if (!mimeDe(nombre).startsWith('image/')) return nombre
  const origen = path.join(DIR, nombre), nuevo = `${path.parse(nombre).name.replace(/^tmp_/, 'foto_')}.webp`
  if (nuevo === nombre) return nombre
  const destino = path.join(DIR, nuevo)
  try {
    await sharp(origen, { limitInputPixels: 80e6 }).rotate().resize({ width: lado, height: lado, fit: 'inside', withoutEnlargement: true }).webp({ quality: calidad, effort: 4 }).toFile(destino)
    const [a, b] = await Promise.all([fs.stat(origen), fs.stat(destino)])
    if (b.size >= a.size && /\.(jpe?g|png|webp)$/i.test(nombre)) { await fs.unlink(destino); return nombre }   // ya venía liviana
    await fs.unlink(origen)
    return nuevo
  } catch (e) {
    console.error('[archivos] No se pudo optimizar', nombre, e.message)
    await fs.unlink(destino).catch(() => {})
    return nombre
  }
}

export async function registrar(nombre) {
  const { size } = await fs.stat(path.join(DIR, nombre))
  await pool.query(`INSERT IGNORE INTO archivos (nombre, mime, bytes) VALUES (?, ?, ?)`, [nombre, mimeDe(nombre), size])
  despertar()
}

// Va después de multer: deja req.file apuntando al archivo ya optimizado
export const optimizarSubida = (opciones) => async (req, _res, next) => {
  try {
    if (req.file) {
      req.file.filename = await optimizar(req.file.filename, opciones)
      req.file.path = path.join(DIR, req.file.filename)
      await registrar(req.file.filename)
    }
    next()
  } catch (e) { next(e) }
}

// ── ¿De quién es? Arma la carpeta que le toca en Drive ──────────────────────
//   Clientes / Carolina Vélez (N° 12) / Familia Ruiz / Casa Ruiz / Planos
//   Clientes / Ana Gómez (N° 3) / Mi casa / Trabajos / N° 45 Tablero nuevo
//   Mercado Libre / 2026-12
const aLista = (v) => { try { const l = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(l) ? l : [] } catch { return [] } }
export async function ubicar(nombre, fecha) {
  const como = `%/${nombre.replace(/[\\%_]/g, '\\$&')}`, dentro = `%${nombre.replace(/[\\%_]/g, '\\$&')}%`
  const mes = new Date(fecha || Date.now()).toISOString().slice(0, 7)
  let prop = null, sub = []
  const [[pl]] = await pool.query(`SELECT propiedad_id FROM planos WHERE archivo_url LIKE ? LIMIT 1`, [como])
  if (pl) { prop = pl.propiedad_id; sub = [['planos', 'Planos']] }
  if (!prop) {
    const [ts] = await pool.query(`SELECT id, propiedad_id, titulo, foto_portada_url, fotos_adicionales FROM trabajos_cliente WHERE foto_portada_url LIKE ? OR fotos_adicionales LIKE ? LIMIT 5`, [como, dentro])
    const t = ts.find(x => String(x.foto_portada_url || '').endsWith(`/${nombre}`) || JSON.stringify(aLista(x.fotos_adicionales)).includes(nombre))
    if (t) { prop = t.propiedad_id; sub = [['trabajos', 'Trabajos'], [`t${t.id}`, `N° ${t.id} ${t.titulo || ''}`]] }
  }
  if (!prop) {
    const [[g]] = await pool.query(`SELECT t.id, t.propiedad_id, t.titulo FROM gastos_trabajo g JOIN trabajos_cliente t ON t.id = g.trabajo_id WHERE g.foto_url LIKE ? LIMIT 1`, [como])
    if (g) { prop = g.propiedad_id; sub = [['trabajos', 'Trabajos'], [`t${g.id}`, `N° ${g.id} ${g.titulo || ''}`], ['compras', 'Compras']] }
  }
  if (!prop) {
    const [[r]] = await pool.query(`SELECT r.id, v.propiedad_id, r.descripcion FROM relevamientos r JOIN visitas_tecnicas v ON v.id = r.visita_id WHERE r.fotos_drive LIKE ? LIMIT 1`, [dentro])
    if (r) { prop = r.propiedad_id; sub = [['relevamientos', 'Relevamientos'], [`r${r.id}`, `N° ${r.id} ${String(r.descripcion || '').slice(0, 40)}`]] }
  }
  if (!prop) {
    const [[e]] = await pool.query(`SELECT id, nombre, propiedad_id FROM entidades WHERE foto_perfil_url LIKE ? LIMIT 1`, [como])
    if (e) { prop = e.propiedad_id; sub = [['equipos', 'Equipos'], [`e${e.id}`, e.nombre]] }
  }
  if (!prop) {
    const [[p]] = await pool.query(`SELECT id FROM propiedades WHERE foto_portada_url LIKE ? LIMIT 1`, [como])
    if (p) prop = p.id
  }
  if (prop) {
    const [[d]] = await pool.query(
      `SELECT p.id, p.nombre, p.cliente_id, u.nombre AS cliente, f.id AS final_id, f.nombre AS final
       FROM propiedades p JOIN clientes c ON c.id = p.cliente_id JOIN users u ON u.id = c.user_id
       LEFT JOIN clientes_finales f ON f.id = p.cliente_final_id WHERE p.id = ?`, [prop])
    if (d) {
      const ruta = [{ clave: 'clientes', nombre: 'Clientes' }, { clave: `c${d.cliente_id}`, nombre: `${d.cliente} (N° ${d.cliente_id})` }]
      if (d.final_id) ruta.push({ clave: `c${d.cliente_id}/f${d.final_id}`, nombre: d.final })
      ruta.push({ clave: `p${d.id}/f${d.final_id || 0}`, nombre: d.nombre })
      let k = `p${d.id}/f${d.final_id || 0}`
      for (const [c, n] of sub) { k += `/${c}`; ruta.push({ clave: k, nombre: n }) }
      return ruta
    }
  }
  const [[tk]] = await pool.query(`SELECT 1 AS x FROM tickets WHERE imagen_path LIKE ? LIMIT 1`, [como])
  if (tk) return [{ clave: 'ml', nombre: 'Mercado Libre' }, { clave: `ml/${mes}`, nombre: mes }]
  return null
}
const SIN_DUENO = [{ clave: 'sin', nombre: 'Sin clasificar' }]
const claveDe = (ruta) => ruta[ruta.length - 1].clave
// La foto se sube antes de guardar el trabajo: se le da tiempo a que tenga dueño
const ESPERA_HORAS = Number(process.env.DRIVE_ESPERA_HORAS || 3)

// ── Subir a Drive en segundo plano, de a uno ─────────────────────────────────
let trabajando = false, reintentar = 0
const despertar = () => { if (!trabajando) setTimeout(() => subirPendientes().catch(() => {}), 300).unref?.() }

export async function subirPendientes(max = 200) {
  if (trabajando || Date.now() < reintentar || !(await conectado())) return 0
  trabajando = true
  let n = 0
  try {
    const [rows] = await pool.query(`SELECT nombre, mime, created_at, TIMESTAMPDIFF(MINUTE, created_at, NOW()) / 60 AS horas FROM archivos WHERE drive_id IS NULL AND perdido = 0 ORDER BY created_at LIMIT ?`, [max])
    for (const r of rows) {
      let datos
      try { datos = await fs.readFile(path.join(DIR, r.nombre)) } catch {
        await pool.query(`UPDATE archivos SET perdido = 1 WHERE nombre = ?`, [r.nombre])
        continue
      }
      let ruta = await ubicar(r.nombre, r.created_at)
      if (!ruta) {
        if (Number(r.horas) < ESPERA_HORAS) continue
        ruta = SIN_DUENO
      }
      const id = await subirADrive({ nombre: r.nombre, mime: r.mime, datos, ruta })
      const [u] = await pool.query(`UPDATE archivos SET drive_id = ?, carpeta = ?, bytes = ?, subido_at = NOW() WHERE nombre = ?`, [id, claveDe(ruta), datos.length, r.nombre])
      if (!u.affectedRows) await borrarDeDrive(id).catch(() => {})       // lo borraron mientras subía
      n++
    }
  } catch (e) {
    console.error('[drive] No se pudo subir, se reintenta en 10 min:', e.message)
    reintentar = Date.now() + 10 * 60000
  } finally { trabajando = false }
  return n
}

// Lo que quedó sin dueño y después se guardó en un trabajo se pasa a su carpeta
async function reclasificar() {
  const [rows] = await pool.query(`SELECT nombre, drive_id, created_at FROM archivos WHERE carpeta = 'sin' AND created_at > NOW() - INTERVAL 60 DAY LIMIT 300`)
  for (const r of rows) {
    const ruta = await ubicar(r.nombre, r.created_at)
    if (!ruta) continue
    await moverEnDrive(r.drive_id, ruta)
    await pool.query(`UPDATE archivos SET carpeta = ? WHERE nombre = ?`, [claveDe(ruta), r.nombre])
  }
}

// Lo que ya había en el servidor antes de conectar Drive también se sube
async function sumarViejos() {
  const lista = await fs.readdir(DIR).catch(() => [])
  for (const n of lista) {
    if (!NOMBRE.test(n) || /^(scaled_|tmp_.*\.part$)/.test(n) || mimeDe(n) === 'application/octet-stream') continue
    const s = await fs.stat(path.join(DIR, n)).catch(() => null)
    if (!s?.isFile() || Date.now() - s.mtimeMs < 3600000) continue        // recién subido o temporal del lector de tickets
    await pool.query(`INSERT IGNORE INTO archivos (nombre, mime, bytes, created_at) VALUES (?, ?, ?, ?)`, [n, mimeDe(n), s.size, new Date(s.mtimeMs)])
  }
}

// Libera disco: borra copias locales viejas que ya están confirmadas en Drive
export async function limpiarLocales(dias = DIAS_LOCAL) {
  if (!(await conectado())) return 0
  const [rows] = await pool.query(`SELECT nombre, bytes FROM archivos WHERE drive_id IS NOT NULL`)
  const quedan = []
  let n = 0
  for (const r of rows) {
    const f = path.join(DIR, r.nombre), s = await fs.stat(f).catch(() => null)
    if (!s || s.size !== Number(r.bytes)) continue
    quedan.push({ f, t: Math.max(s.mtimeMs, s.atimeMs), bytes: s.size })
  }
  // Las miniaturas se vuelven a armar solas si hacen falta
  for (const x of await fs.readdir(MINI).catch(() => [])) {
    const f = path.join(MINI, x), s = await fs.stat(f).catch(() => null)
    if (s?.isFile()) quedan.push({ f, t: Math.max(s.mtimeMs, s.atimeMs), bytes: s.size })
  }
  // Se va lo que nadie miró en unos días y, si igual ocupa mucho, lo más viejo
  let ocupa = quedan.reduce((a, x) => a + x.bytes, 0)
  for (const x of quedan.sort((a, b) => a.t - b.t)) {
    if (Date.now() - x.t <= dias * 86400000 && ocupa <= TOPE_LOCAL) break
    await fs.unlink(x.f).catch(() => {}); ocupa -= x.bytes; n++
  }
  return n
}

// GET /uploads/:nombre cuando no está en el disco: se trae de Drive
const bajando = new Map()
export async function servirDeDrive(req, res, next) {
  const nombre = String(req.path || '').slice(1)
  if (!['GET', 'HEAD'].includes(req.method) || !NOMBRE.test(nombre) || nombre.includes('..')) return res.status(404).end()
  try {
    const [[a]] = await pool.query(`SELECT drive_id FROM archivos WHERE nombre = ?`, [nombre])
    if (!a?.drive_id) return res.status(404).json({ error: 'Archivo no encontrado' })
    if (!bajando.has(nombre)) {
      bajando.set(nombre, (async () => {
        const datos = await bajarDeDrive(a.drive_id)
        const tmp = path.join(DIR, `${nombre}.part`)
        await fs.writeFile(tmp, datos); await fs.rename(tmp, path.join(DIR, nombre))
      })().finally(() => bajando.delete(nombre)))
    }
    await bajando.get(nombre)
    res.set('Cache-Control', 'private, max-age=31536000, immutable').sendFile(path.join(DIR, nombre))
  } catch (e) { console.error('[drive] No se pudo traer', nombre, e.message); if (!res.headersSent) res.status(502).json({ error: 'No se pudo abrir el archivo, probá de nuevo' }) }
}

// ── Miniaturas: /uploads/foto.webp?w=400 ────────────────────────────────────
// Las listas mostraban la foto entera en un cuadradito. Se arman la primera vez
// y quedan guardadas aparte. Con cualquier problema se manda la original.
const MINI = path.join(DIR, 'mini'), ANCHOS = [400, 1000], armando = new Map()
export async function miniatura(req, res, next) {
  const w = Number(req.query.w), nombre = String(req.path || '').slice(1)
  if (req.method !== 'GET' || !ANCHOS.includes(w) || !NOMBRE.test(nombre) || nombre.includes('..') || !mimeDe(nombre).startsWith('image/')) return next()
  const destino = path.join(MINI, `${w}_${nombre}.webp`)
  try {
    if (!(await fs.stat(destino).catch(() => null))) {
      const origen = path.join(DIR, nombre)
      if (!(await fs.stat(origen).catch(() => null))) return next()      // está en Drive: la trae el siguiente
      if (!armando.has(destino)) {
        armando.set(destino, (async () => {
          await fs.mkdir(MINI, { recursive: true })
          const tmp = `${destino}.${process.pid}.part`
          await sharp(origen, { limitInputPixels: 80e6 }).rotate().resize({ width: w, height: w, fit: 'inside', withoutEnlargement: true }).webp({ quality: 74, effort: 3 }).toFile(tmp)
          await fs.rename(tmp, destino)
        })().finally(() => armando.delete(destino)))
      }
      await armando.get(destino)
    }
    res.set({ 'Cache-Control': 'public, max-age=31536000, immutable', 'Content-Type': 'image/webp' }).sendFile(destino)
  } catch (e) { console.error('[miniatura]', nombre, e.message); if (!res.headersSent) next() }
}

// Cuánto ocupa hoy en el servidor
export async function ocupado() {
  let bytes = 0
  for (const d of [DIR, MINI]) for (const x of await fs.readdir(d).catch(() => [])) { const s = await fs.stat(path.join(d, x)).catch(() => null); if (s?.isFile()) bytes += s.size }
  return bytes
}

export async function borrarArchivo(nombre) {
  if (!NOMBRE.test(nombre || '')) return
  for (const w of ANCHOS) await fs.unlink(path.join(MINI, `${w}_${nombre}.webp`)).catch(() => {})
  await fs.unlink(path.join(DIR, nombre)).catch(() => {})
  const [[a]] = await pool.query(`SELECT drive_id FROM archivos WHERE nombre = ?`, [nombre])
  if (a?.drive_id) await borrarDeDrive(a.drive_id).catch(() => {})
  await pool.query(`DELETE FROM archivos WHERE nombre = ?`, [nombre])
}

export async function vueltaArchivos(completa = true) {
  if (!(await conectado())) return
  if (completa) await sumarViejos()
  await subirPendientes()
  if (completa) { await reclasificar(); await limpiarLocales() }
}
export function iniciarArchivos() {
  let n = 0
  const correr = () => vueltaArchivos(n++ % 18 === 0).catch(e => console.error('[archivos]', e.message))
  setTimeout(correr, 20000).unref?.()
  setInterval(correr, 10 * 60000).unref?.()       // sube cada 10 min; ordena y limpia cada 3 h
}
