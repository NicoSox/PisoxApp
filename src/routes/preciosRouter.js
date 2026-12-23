// src/routes/preciosRouter.js — requireAuth se aplica al montar en app.js
import { Router } from 'express'
import { requireRole } from '../middlewares/auth.js'
import { listar, crear, actualizar, eliminar, aumentar } from '../controllers/preciosController.js'

const r = Router()
const staff = requireRole('admin', 'superadmin', 'tecnico', 'relevador')
const superadmin = requireRole('superadmin')
r.get   ('/',        staff, listar)
r.post  ('/',        superadmin, crear)
r.post  ('/aumento', superadmin, aumentar)
r.put   ('/:id',     superadmin, actualizar)
r.delete('/:id',     superadmin, eliminar)
export default r
