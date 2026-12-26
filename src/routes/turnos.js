// src/routes/turnos.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import {
  getTurnosDisponibles, getAgenda, getAgendaEquipo, crearTurno, updateEstadoTurno,
  getNotificaciones, marcarLeida, marcarTodasLeidas, probarAviso,
} from '../controllers/turnosController.js'
import { getCalendario, getVencimientos, crearNota, editarNota, borrarNota } from '../controllers/calendarioController.js'

const r = Router()
const staff = requireRole('admin','superadmin','tecnico')

r.get  ('/disponibles',          requireAuth, getTurnosDisponibles)
r.get  ('/agenda',               requireAuth, getAgenda)
r.get  ('/equipo',               requireAuth, getAgendaEquipo)
// Calendario único (Meli + visitas + trabajos + licencias) y notas propias
const equipo = requireRole('admin','superadmin','tecnico','relevador')
r.get   ('/calendario',          requireAuth, equipo, getCalendario)
r.get   ('/vencimientos',        requireAuth, equipo, getVencimientos)
r.post  ('/notas',               requireAuth, equipo, crearNota)
r.put   ('/notas/:id',           requireAuth, equipo, editarNota)
r.delete('/notas/:id',           requireAuth, equipo, borrarNota)
r.post ('/',                     requireAuth, crearTurno)
r.patch('/:id/estado',           requireAuth, updateEstadoTurno)

// Notificaciones
r.get  ('/notificaciones',       requireAuth, getNotificaciones)
r.post ('/notificaciones/probar', requireAuth, probarAviso)
r.patch('/notificaciones/todas', requireAuth, marcarTodasLeidas)   // antes que /:id: si no, "todas" se tomaba como un id
r.patch('/notificaciones/:id',   requireAuth, marcarLeida)

export default r
