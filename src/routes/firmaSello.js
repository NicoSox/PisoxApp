// src/routes/firmaSello.js — firma y sello de cada cuenta del equipo
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { getFirmaSello, guardarFirmaSello, borrarFirmaSello } from '../controllers/firmaSelloController.js'

const r = Router()
const equipo = requireRole('superadmin', 'admin', 'tecnico', 'relevador')
r.get   ('/',      requireAuth, equipo, getFirmaSello)
r.put   ('/:tipo', requireAuth, equipo, guardarFirmaSello)
r.delete('/:tipo', requireAuth, equipo, borrarFirmaSello)
export default r
