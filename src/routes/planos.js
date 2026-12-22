// src/routes/planos.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { uploadPlano } from '../middlewares/upload.js'
import { listPlanos, createPlano, deletePlano } from '../controllers/planosController.js'

const r = Router()
const staff = requireRole('admin', 'superadmin', 'tecnico', 'relevador')
r.get   ('/',    requireAuth, listPlanos)
r.post  ('/',    requireAuth, staff, uploadPlano.single('archivo'), createPlano)
r.delete('/:id', requireAuth, requireRole('admin', 'superadmin'), deletePlano)
export default r
