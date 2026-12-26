// src/routes/drive.js — conectar el Google Drive de la empresa (superadmin)
import { Router } from 'express'
import pool from '../utils/db.js'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { estado, enlaceConexion, terminarConexion, desconectar } from '../utils/drive.js'
import { vueltaArchivos, ocupado } from '../utils/archivos.js'
import { respaldar, estadoRespaldos } from '../utils/respaldo.js'

const r = Router()
const super_ = [requireAuth, requireRole('superadmin')]
const pagina = (ok, texto) => `<!DOCTYPE html><html lang="es"><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;text-align:center;padding:60px 24px;color:#22223a"><h1 style="font-size:48px;margin:0">${ok ? '✅' : '⚠️'}</h1><h2>${ok ? 'Drive conectado' : 'No se pudo conectar'}</h2><p>${String(texto).replace(/[<>&]/g, '')}</p></body></html>`

r.get('/estado', super_, async (_req, res) => {
  const [[n]] = await pool.query(`SELECT COUNT(*) AS total, COALESCE(SUM(drive_id IS NOT NULL), 0) AS en_drive, COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(carpeta = 'sin'), 0) AS sin FROM archivos WHERE perdido = 0`)
  res.json({ ...(await estado()), total: Number(n.total), en_drive: Number(n.en_drive), bytes: Number(n.bytes), sin_clasificar: Number(n.sin), en_servidor: await ocupado(), respaldo: await estadoRespaldos() })
})
r.get('/conectar', super_, async (_req, res) => res.json({ url: await enlaceConexion() }))
r.post('/subir', super_, async (_req, res) => { vueltaArchivos().catch(e => console.error('[archivos]', e.message)); res.json({ ok: true }) })
// Copia de la base, ahora
r.post('/respaldo', super_, async (_req, res) => res.json({ ok: true, ...(await respaldar()) }))
r.delete('/', super_, async (_req, res) => { await desconectar(); res.json({ ok: true }) })
// Acá vuelve Google después de aceptar (sin sesión: lo valida el "state")
r.get('/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error('Cancelaste el permiso.')
    await terminarConexion(String(req.query.code || ''), String(req.query.state || ''))
    vueltaArchivos().catch(e => console.error('[archivos]', e.message))
    res.send(pagina(true, 'Ya podés cerrar esta ventana y volver a la app.'))
  } catch (e) { res.status(400).send(pagina(false, e.message)) }
})
export default r
