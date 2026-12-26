// src/middlewares/unaVez.js
// Con mala señal la app puede mandar algo, que llegue, y perder la respuesta: al
// volver la conexión lo manda de nuevo. Con el encabezado X-Clave (única por
// pedido) la segunda vez se devuelve lo mismo en lugar de cargarlo doble.
import pool from '../utils/db.js'
import { verifyJwt } from '../utils/jwt.js'

export async function unaVez(req, res, next) {
  const clave = String(req.headers['x-clave'] || '')
  if (req.method === 'GET' || !/^[\w-]{16,64}$/.test(clave)) return next()
  let user = 0
  try { user = Number(verifyJwt(String(req.headers.authorization || '').slice(7)).userId) || 0 } catch { return next() }   // sin sesión válida, que conteste la ruta
  if (!user) return next()
  try {
    // Uno que quedó a medias (se reinició el servidor) se puede volver a intentar
    await pool.query(`DELETE FROM pedidos_unicos WHERE clave = ? AND user_id = ? AND estado IS NULL AND creado < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 3 MINUTE)`, [clave, user])
    const [r] = await pool.query(`INSERT IGNORE INTO pedidos_unicos (clave, user_id, creado) VALUES (?, ?, UTC_TIMESTAMP())`, [clave, user])
    if (!r.affectedRows) {
      const [[p]] = await pool.query(`SELECT estado, respuesta FROM pedidos_unicos WHERE clave = ? AND user_id = ?`, [clave, user])
      if (!p?.estado) return res.status(409).json({ error: 'Ya se está procesando', en_curso: true })
      return res.status(p.estado).json(JSON.parse(p.respuesta || 'null'))
    }
  } catch (e) { console.error('[unaVez]', e.message); return next() }
  const json = res.json.bind(res), donde = [clave, user]
  let dicho = false
  res.json = (dato) => {
    dicho = true
    // Solo se recuerda lo que salió bien: un error se puede corregir y reintentar
    const guardar = res.statusCode < 300
      ? pool.query(`UPDATE pedidos_unicos SET estado = ?, respuesta = ? WHERE clave = ? AND user_id = ?`, [res.statusCode, JSON.stringify(dato ?? null), ...donde])
      : pool.query(`DELETE FROM pedidos_unicos WHERE clave = ? AND user_id = ?`, donde)
    guardar.catch(e => console.error('[unaVez]', e.message)).finally(() => json(dato))
    return res
  }
  res.on('close', () => { if (!dicho) pool.query(`DELETE FROM pedidos_unicos WHERE clave = ? AND user_id = ? AND estado IS NULL`, donde).catch(() => {}) })
  next()
}
export const olvidarPedidos = () => pool.query(`DELETE FROM pedidos_unicos WHERE creado < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 15 DAY)`)
