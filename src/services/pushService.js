// src/services/pushService.js
// Avisos: siempre quedan guardados (campanita de la app) y, si el teléfono está
// registrado, salen como notificación con el sonido de Pisox (Expo Push, gratis).
import pool from '../utils/db.js'

const EXPO_PUSH_URL = process.env.EXPO_PUSH_URL || 'https://exp.host/--/api/v2/push/send'
const SONIDO = 'pisox_aviso.wav'

/**
 * @param {string} tipo - 'visita'|'trabajo'|'plano'|'presupuesto'|'chat'|'cliente'|'general'...
 * @param {number|null} referenciaId - qué abrir al tocar el aviso
 */
export async function notificar(userId, titulo, cuerpo, tipo = 'general', referenciaId = null) {
  const [r] = await pool.execute(
    `INSERT INTO notificaciones (user_id, titulo, cuerpo, tipo, referencia_id) VALUES (?, ?, ?, ?, ?)`,
    [userId, titulo, cuerpo, tipo, referenciaId])
  const [[user]] = await pool.execute(`SELECT expo_push_token, push_activo, push_canales FROM users WHERE id = ? AND activo = 1`, [userId])
  if (!user?.expo_push_token || !user.push_activo) return
  // No se espera a Expo: si anda lento, no demora a quien está usando la app
  mandar(user, r.insertId, { title: titulo, body: cuerpo, data: { id: r.insertId, tipo, referenciaId, para: userId } }).catch(e => console.error('[push]', e.message))
}

async function mandar(user, notifId, mensaje) {
  const res = await fetch(EXPO_PUSH_URL, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({
      to: user.expo_push_token, ...mensaje, priority: 'high', sound: user.push_canales ? SONIDO : 'default',
      // Una versión vieja de la app no tiene estos canales: ahí Android no la mostraría
      ...(user.push_canales ? { channelId: mensaje.data.tipo === 'chat' ? 'pisox-mensajes' : 'pisox-trabajos' } : {}),
    }),
  })
  const j = await res.json().catch(() => null), t = Array.isArray(j?.data) ? j.data[0] : j?.data
  if (t?.status === 'ok') await pool.execute(`UPDATE notificaciones SET enviada_push = 1 WHERE id = ?`, [notifId])
  else if (t?.details?.error === 'DeviceNotRegistered') await pool.execute(`UPDATE users SET expo_push_token = NULL WHERE expo_push_token = ?`, [user.expo_push_token])
  else console.error('[push] Expo no lo aceptó:', t?.message || j?.errors?.[0]?.message || res.status)
}

/** Notifica a todos los admin y superadmin */
export async function notificarAdmins(titulo, cuerpo, tipo = 'general', referenciaId = null) {
  const [admins] = await pool.execute(`SELECT id FROM users WHERE rol IN ('admin','superadmin') AND activo = 1`)
  await Promise.all(admins.map(a => notificar(a.id, titulo, cuerpo, tipo, referenciaId)))
}
