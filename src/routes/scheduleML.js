// src/routes/scheduleML.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { listarSchedule, crearSchedule, eliminarSchedule, getScheduleMes, getMiEstadoML, setHabilitadoML, getMovidos, mover, volver } from '../controllers/scheduleMLController.js'

const r = Router()
const admin = requireRole('admin','superadmin')
const staff = requireRole('admin','superadmin','tecnico','relevador')

r.get   ('/',                  requireAuth, admin, listarSchedule)
r.get   ('/mes',               requireAuth, staff, getScheduleMes)
r.get   ('/mi-estado',         requireAuth, getMiEstadoML)
r.post  ('/',                  requireAuth, admin, crearSchedule)
r.get   ('/movidos',           requireAuth, admin, getMovidos)
r.post  ('/mover',             requireAuth, admin, mover)
r.post  ('/volver',            requireAuth, admin, volver)
r.delete('/:id',                requireAuth, admin, eliminarSchedule)
r.patch ('/habilitar/:tecnicoId', requireAuth, requireRole('superadmin'), setHabilitadoML)

export default r
