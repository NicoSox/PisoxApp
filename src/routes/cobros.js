// src/routes/cobros.js (requireAuth ya aplicado en app.js)
import { Router } from 'express'
import { requireRole } from '../middlewares/auth.js'
import { listar, cuenta, registrar, anular, ajustar } from '../controllers/cobrosController.js'

const r = Router()
const admin = requireRole('admin', 'superadmin')
r.get   ('/',            admin, listar)
r.get   ('/trabajo/:id', cuenta)
r.post  ('/trabajo/:id', registrar)
r.put   ('/trabajo/:id', admin, ajustar)
r.delete('/:id',         admin, anular)
export default r
