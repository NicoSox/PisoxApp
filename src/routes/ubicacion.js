// src/routes/ubicacion.js
import { Router } from 'express'
import { requireRole } from '../middlewares/auth.js'
import { guardarPosicion, marcar, verMarcas, ubicarLugar, mapa, verProximo, yendo, motivo } from '../controllers/ubicacionController.js'

const r = Router()
const admin = requireRole('admin', 'superadmin')
const staff = requireRole('admin', 'superadmin', 'tecnico', 'relevador')
r.post('/mia',       staff, guardarPosicion)
r.get ('/proximo',   staff, verProximo)
r.post('/yendo',     staff, yendo)
r.post('/motivo',    staff, motivo)
r.post('/marca',     staff, marcar)
r.get ('/marcas',    staff, verMarcas)
r.put ('/lugar/:id', admin, ubicarLugar)
r.get ('/mapa',      admin, mapa)
export default r
