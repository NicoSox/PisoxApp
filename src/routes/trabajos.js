// src/routes/trabajos.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { upload } from '../middlewares/upload.js'
import { optimizarSubida } from '../utils/archivos.js'
import { rejectLargeUploads } from '../middlewares/security.js'
import {
  listTrabajos, getMisTrabajos, getTrabajo, createTrabajo, updateTrabajo,
  uploadFotoTrabajo, responderPresupuesto, agendarTrabajo, cambiarTurnoTrabajo,
  solicitarReprogramacion, habilitarReprogramacion, getCertificado, presupuestoDelTrabajo, calificar, getConformidad, firmarConformidad, pedirConformidad, resumenMes,
} from '../controllers/trabajosController.js'

const r = Router()
const admin = requireRole('admin','superadmin')
const staff = requireRole('admin','superadmin','tecnico')

r.post  ('/upload-foto', requireAuth, staff, rejectLargeUploads, upload.single('foto'), optimizarSubida(), uploadFotoTrabajo)

r.get   ('/mis-trabajos',              requireAuth, getMisTrabajos)
r.get   ('/',                          requireAuth, staff, listTrabajos)
r.get   ('/:id/certificado',           requireAuth, getCertificado)
r.get   ('/:id/conformidad',           requireAuth, getConformidad)
r.post  ('/:id/conformidad',           requireAuth, firmarConformidad)
r.post  ('/:id/conformidad/pedir',     requireAuth, pedirConformidad)
r.get   ('/resumen-mes',               requireAuth, requireRole('superadmin'), resumenMes)
r.patch ('/:id/calificar',             requireAuth, calificar)
r.get   ('/:id/presupuesto',           requireAuth, presupuestoDelTrabajo)
r.get   ('/:id',                       requireAuth, getTrabajo)
r.post  ('/',                          requireAuth, admin, createTrabajo)
r.put   ('/:id',                       requireAuth, staff, updateTrabajo)
r.patch ('/:id/responder-presupuesto', requireAuth, responderPresupuesto)
r.post  ('/:id/agendar',               requireAuth, agendarTrabajo)
r.post  ('/:id/cambiar-turno',         requireAuth, cambiarTurnoTrabajo)
r.patch ('/:id/reprogramar',           requireAuth, solicitarReprogramacion)
r.patch ('/:id/habilitar-reprogramacion', requireAuth, admin, habilitarReprogramacion)

export default r
