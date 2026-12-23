// src/routes/configuracion.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { getConfiguracion, updateConfiguracion, listFeriados, guardarFeriado, cambiarFeriado, borrarFeriado } from '../controllers/configuracionController.js'

const r = Router()
const super_ = requireRole('superadmin')

r.get('/',  requireAuth, getConfiguracion)
r.put('/',  requireAuth, super_, updateConfiguracion)
r.get   ('/feriados',        requireAuth, listFeriados)
r.post  ('/feriados',        requireAuth, super_, guardarFeriado)
r.patch ('/feriados/:fecha', requireAuth, super_, cambiarFeriado)
r.delete('/feriados/:fecha', requireAuth, super_, borrarFeriado)

export default r
