// src/routes/lugares.js — vistas armadas para la app del cliente
import { Router } from 'express'
import { requireAuth } from '../middlewares/auth.js'
import { resumenCliente, panoramaLugar, categoriaLugar } from '../controllers/lugaresController.js'

const r = Router()
r.get('/resumen',                requireAuth, resumenCliente)
r.get('/:id/panorama',           requireAuth, panoramaLugar)
r.get('/:id/categoria/:tipoId',  requireAuth, categoriaLugar)
export default r
