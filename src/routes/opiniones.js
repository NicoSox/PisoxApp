// src/routes/opiniones.js — requireAuth se aplica al montar en app.js
import { Router } from 'express'
import { requireRole } from '../middlewares/auth.js'
import { pendiente, opinar, misTecnicos, cambiarFavorito, ranking, listar, mias } from '../controllers/opinionesController.js'

const r = Router(), admin = requireRole('admin', 'superadmin')
r.get ('/pendiente',     pendiente)
r.get ('/favoritos',     misTecnicos)
r.put ('/favoritos/:id', cambiarFavorito)
r.get ('/mias',          requireRole('tecnico', 'relevador'), mias)
r.get ('/ranking',       admin, ranking)
r.get ('/',              admin, listar)
r.post('/',              opinar)
export default r
