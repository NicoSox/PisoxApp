// src/utils/drive.js
// Google Drive de la empresa, gratis (15 GB), sin librerías extra.
//   · Permiso mínimo (drive.file): la app ve SOLO lo que ella misma sube.
//   · La llave de acceso se guarda cifrada en la base, nunca se muestra.
//   · Las credenciales van en las variables de entorno del servidor:
//     GOOGLE_DRIVE_CLIENT_ID y GOOGLE_DRIVE_CLIENT_SECRET.
import crypto from 'crypto'
import pool from './db.js'

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN = process.env.GDRIVE_TOKEN_URL || 'https://oauth2.googleapis.com/token'
const API = process.env.GDRIVE_API_URL || 'https://www.googleapis.com'
const SCOPE = 'https://www.googleapis.com/auth/drive.file'
export const redireccion = () => `${process.env.API_URL || ''}/api/drive/callback`

const llave = () => crypto.createHash('sha256').update(`drive:${process.env.JWT_SECRET}`).digest()
function cifrar(t) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', llave(), iv)
  const d = Buffer.concat([c.update(t, 'utf8'), c.final()])
  return [iv, c.getAuthTag(), d].map(x => x.toString('base64')).join('.')
}
function descifrar(v) {
  try {
    const [iv, tag, d] = v.split('.').map(x => Buffer.from(x, 'base64'))
    const c = crypto.createDecipheriv('aes-256-gcm', llave(), iv); c.setAuthTag(tag)
    return Buffer.concat([c.update(d), c.final()]).toString('utf8')
  } catch { return null }        // cambió JWT_SECRET: hay que conectar de nuevo
}
let cache = null
async function datos() {
  if (cache) return cache
  const [rows] = await pool.query(`SELECT clave, valor FROM secretos WHERE clave LIKE 'drive_%'`)
  cache = { ...Object.fromEntries(rows.map(r => [r.clave.slice(6), descifrar(r.valor)])), id: (process.env.GOOGLE_DRIVE_CLIENT_ID || '').trim(), secreto: (process.env.GOOGLE_DRIVE_CLIENT_SECRET || '').trim() }
  return cache
}
async function guardar(o) {
  for (const [k, v] of Object.entries(o)) await pool.query(`INSERT INTO secretos (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)`, [`drive_${k}`, cifrar(String(v))])
  cache = null; acceso = null
}

export const conectado = async () => { const d = await datos(); return !!(d.refresh && d.id && d.secreto) }
export async function desconectar() { await pool.query(`DELETE FROM secretos WHERE clave IN ('drive_refresh', 'drive_email')`); cache = null; acceso = null; vistas.clear() }

// El "state" va firmado y vence a los 15 min: nadie de afuera puede conectar su propio Drive
const firma = (t) => crypto.createHmac('sha256', llave()).update(t).digest('hex')
const nuevoState = () => { const t = `${Date.now()}.${crypto.randomBytes(12).toString('hex')}`; return `${t}.${firma(t)}` }
function stateValido(v) {
  const [ts, n, f] = String(v).split('.'), ok = firma(`${ts}.${n}`)
  return !!f && f.length === ok.length && crypto.timingSafeEqual(Buffer.from(f), Buffer.from(ok)) && Date.now() - Number(ts) < 900000
}
export async function enlaceConexion() {
  const d = await datos()
  if (!d.id || !d.secreto) throw Object.assign(new Error('Faltan GOOGLE_DRIVE_CLIENT_ID y GOOGLE_DRIVE_CLIENT_SECRET en el servidor'), { status: 400 })
  return `${AUTH}?${new URLSearchParams({ client_id: d.id, redirect_uri: redireccion(), response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', state: nuevoState() })}`
}

async function pedirToken(cuerpo) {
  const r = await fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(cuerpo), signal: AbortSignal.timeout(20000) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(j.error === 'invalid_grant' ? 'Google cortó la conexión: conectá Drive de nuevo' : `Google respondió: ${j.error || r.status}`), { codigo: j.error })
  return j
}

export async function terminarConexion(code, state) {
  if (!stateValido(state)) throw new Error('El enlace venció. Volvé a tocar "Conectar" desde la app.')
  const d = await datos()
  const j = await pedirToken({ code, client_id: d.id, client_secret: d.secreto, redirect_uri: redireccion(), grant_type: 'authorization_code' })
  if (!j.refresh_token) throw new Error('Google no dio permiso permanente. Probá de nuevo.')
  await guardar({ refresh: j.refresh_token })
  const { user } = await (await pedir('/drive/v3/about?fields=user(emailAddress)')).json()
  const email = user?.emailAddress || ''
  // Si es otra cuenta, las carpetas de la anterior no sirven
  const [[ant]] = await pool.query(`SELECT valor FROM secretos WHERE clave = 'drive_cuenta'`)
  if (ant && descifrar(ant.valor) !== email) await pool.query(`DELETE FROM drive_carpetas`)
  vistas.clear()
  await guardar({ email, cuenta: email })
}

let acceso = null
async function token() {
  if (acceso && acceso.vence > Date.now()) return acceso.t
  const d = await datos()
  if (!d.refresh) throw new Error('Drive no está conectado')
  const j = await pedirToken({ refresh_token: d.refresh, client_id: d.id, client_secret: d.secreto, grant_type: 'refresh_token' })
  acceso = { t: j.access_token, vence: Date.now() + (Number(j.expires_in || 3600) - 120) * 1000 }
  return acceso.t
}
async function pedir(ruta, op = {}) {
  const r = await fetch(`${API}${ruta}`, { ...op, headers: { ...(op.headers || {}), Authorization: `Bearer ${await token()}` }, signal: AbortSignal.timeout(90000) })
  if (!r.ok) throw Object.assign(new Error(`Drive ${r.status}: ${(await r.text()).slice(0, 160)}`), { status: 502, http: r.status })
  return r
}

async function crearCarpeta(name, padre) {
  const r = await pedir('/drive/v3/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(padre ? { parents: [padre] } : {}) }) })
  return (await r.json()).id
}
// Carpetas: la ruta es una lista de { clave, nombre }. La clave no cambia nunca
// (c12 = cliente 12), así que si el cliente cambia de nombre se renombra la
// carpeta en vez de crear otra.
const limpio = (n) => String(n || '').replace(/[\\/\n\r\t]+/g, ' ').trim().slice(0, 100) || 'Sin nombre'
const vistas = new Map()       // clave → { id, nombre, t } revisadas hace poco
async function carpeta(ruta) {
  let padre = null, padreNuevo = false
  for (const paso of [{ clave: 'raiz', nombre: 'Pisox archivos' }, ...ruta]) {
    const nombre = limpio(paso.nombre), v = vistas.get(paso.clave)
    if (!padreNuevo && v && v.nombre === nombre && Date.now() - v.t < 3600000) { padre = v.id; continue }
    const [[g]] = await pool.query(`SELECT drive_id FROM drive_carpetas WHERE clave = ?`, [paso.clave])
    let id = padreNuevo ? null : g?.drive_id
    if (id) {
      // ¿Sigue ahí? (la pueden haber mandado a la papelera desde Drive)
      try {
        const f = await (await pedir(`/drive/v3/files/${id}?fields=id,name,trashed`)).json()
        if (f.trashed) id = null
        else if (f.name !== nombre) await pedir(`/drive/v3/files/${id}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nombre }) })
      } catch (e) { if (e.http !== 404) throw e; id = null }
    }
    if (!id) {
      id = await crearCarpeta(nombre, padre)
      padreNuevo = true
      await pool.query(`INSERT INTO drive_carpetas (clave, drive_id, nombre) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE drive_id = VALUES(drive_id), nombre = VALUES(nombre)`, [paso.clave, id, nombre])
    }
    vistas.set(paso.clave, { id, nombre, t: Date.now() })
    padre = id
  }
  return padre
}

export async function subirADrive({ nombre, mime, datos: d, ruta }) {
  const b = crypto.randomUUID()
  const subir = async () => pedir('/upload/drive/v3/files?uploadType=multipart&fields=id,size', {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` },
    body: Buffer.concat([Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: nombre, parents: [await carpeta(ruta)] })}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`), d, Buffer.from(`\r\n--${b}--`)]),
  })
  let r
  try { r = await subir() } catch (e) {
    if (e.http !== 404) throw e
    vistas.clear()             // borraron la carpeta: se arma de nuevo
    r = await subir()
  }
  const j = await r.json()
  if (!j.id || Number(j.size) !== d.length) throw new Error('Drive no confirmó el archivo completo')
  return j.id
}
export async function moverEnDrive(id, ruta) {
  const destino = await carpeta(ruta)
  const { parents = [] } = await (await pedir(`/drive/v3/files/${id}?fields=parents`)).json()
  if (parents.includes(destino)) return
  await pedir(`/drive/v3/files/${id}?addParents=${destino}&removeParents=${parents.join(',')}&fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' })
}
export const bajarDeDrive = async (id) => Buffer.from(await (await pedir(`/drive/v3/files/${encodeURIComponent(id)}?alt=media`)).arrayBuffer())
export const borrarDeDrive = (id) => pedir(`/drive/v3/files/${encodeURIComponent(id)}`, { method: 'DELETE' })

export async function estado() {
  const d = await datos()
  const r = { credenciales: !!(d.id && d.secreto), conectado: !!d.refresh, email: d.email || null, redireccion: redireccion() }
  if (r.conectado) {
    try {
      const { storageQuota: q } = await (await pedir('/drive/v3/about?fields=storageQuota')).json()
      r.usado = Number(q?.usage || 0); r.limite = Number(q?.limit || 0)
    } catch (e) { r.error = e.message }
  }
  return r
}
