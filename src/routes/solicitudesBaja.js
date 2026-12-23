// src/routes/solicitudesBaja.js — requireAuth se aplica al montar en app.js
import { Router } from 'express'
import { crearSolicitud, misSolicitudes, listarSolicitudes, responderSolicitud } from '../controllers/solicitudesBajaController.js'

const r = Router()
r.get  ('/mias', misSolicitudes)
r.get  ('/',     listarSolicitudes)
r.post ('/',     crearSolicitud)
r.patch('/:id',  responderSolicitud)
export default r
