// src/routes/firmaSello.js — firma y sello de los certificados (admin general)
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { getFirmaSello, guardarFirmaSello, borrarFirmaSello } from '../controllers/firmaSelloController.js'

const r = Router()
const superadmin = requireRole('superadmin')
r.get   ('/',      requireAuth, superadmin, getFirmaSello)
r.put   ('/:tipo', requireAuth, superadmin, guardarFirmaSello)
r.delete('/:tipo', requireAuth, superadmin, borrarFirmaSello)
export default r
