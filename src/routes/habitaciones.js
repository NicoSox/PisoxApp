// src/routes/habitaciones.js
import { Router } from 'express'
import { requireAuth } from '../middlewares/auth.js'
import {
  listHabitaciones, getHabitacion, createHabitacion, createHabitacionesLote,
  updateHabitacion, deleteHabitacion,
} from '../controllers/habitacionesController.js'

// El acceso (cliente dueño o equipo) se controla dentro de cada función.
const r = Router()
r.get   ('/',      requireAuth, listHabitaciones)
r.post  ('/lote',  requireAuth, createHabitacionesLote)
r.get   ('/:id',   requireAuth, getHabitacion)
r.post  ('/',      requireAuth, createHabitacion)
r.put   ('/:id',   requireAuth, updateHabitacion)
r.delete('/:id',   requireAuth, deleteHabitacion)
export default r
