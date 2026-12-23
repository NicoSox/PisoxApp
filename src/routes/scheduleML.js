// src/routes/scheduleML.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import { listarSchedule, crearSchedule, eliminarSchedule, getScheduleMes, getMiEstadoML, setHabilitadoML } from '../controllers/scheduleMLController.js'

const r = Router()
const admin = requireRole('admin','superadmin')
const staff = requireRole('admin','superadmin','tecnico','relevador')

r.get   ('/',                  requireAuth, admin, listarSchedule)
r.get   ('/mes',               requireAuth, staff, getScheduleMes)
r.get   ('/mi-estado',         requireAuth, getMiEstadoML)
r.post  ('/',                  requireAuth, admin, crearSchedule)
r.delete('/:id',                requireAuth, admin, eliminarSchedule)
r.patch ('/habilitar/:tecnicoId', requireAuth, requireRole('superadmin'), setHabilitadoML)

export default r
