// src/routes/planos.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { uploadPlano } from '../middlewares/upload.js'
import { optimizarSubida } from '../utils/archivos.js'
import { listPlanos, getPlano, createPlano, crearDibujo, actualizarPlano, deletePlano } from '../controllers/planosController.js'

const r = Router()
const staff = requireRole('admin', 'superadmin', 'tecnico', 'relevador')
r.get   ('/',    requireAuth, listPlanos)
r.post  ('/',    requireAuth, staff, uploadPlano.single('archivo'), optimizarSubida({ lado: 3200, calidad: 88 }), createPlano)
r.post  ('/dibujo', requireAuth, staff, crearDibujo)
r.get   ('/:id', requireAuth, getPlano)
r.put   ('/:id', requireAuth, staff, actualizarPlano)
r.delete('/:id', requireAuth, requireRole('admin', 'superadmin'), deletePlano)
export default r
