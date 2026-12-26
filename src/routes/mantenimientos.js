// src/routes/mantenimientos.js (requireAuth ya aplicado en app.js)
import { Router } from 'express'
import { requireRole } from '../middlewares/auth.js'
import { listar, detalle, crear, cambiar, avisarYa } from '../controllers/mantenimientosController.js'

const r = Router()
const admin = requireRole('admin', 'superadmin'), puede = requireRole('admin', 'superadmin', 'user')
r.get ('/',           puede, listar)
r.post('/',           admin, crear)
r.get ('/:id',        puede, detalle)
r.put ('/:id',        puede, cambiar)
r.post('/:id/avisar', admin, avisarYa)
export default r
