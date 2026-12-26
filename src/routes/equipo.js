// src/routes/equipo.js (requireAuth ya aplicado en app.js)
import { Router } from 'express'
import { requireRole } from '../middlewares/auth.js'
import * as c from '../controllers/equipoController.js'
import * as s from '../controllers/sueldosController.js'

const r = Router()
const admin = requireRole('admin', 'superadmin'), super_ = requireRole('superadmin'), staff = requireRole('admin', 'superadmin', 'tecnico', 'relevador')
r.get   ('/registro',            staff, c.registro)
r.get   ('/fijos',               admin, c.listarFijos)
r.post  ('/fijos',               admin, c.crearFijo)
r.put   ('/fijos/:id',           admin, c.editarFijo)
r.delete('/fijos/:id',           admin, c.borrarFijo)
r.get   ('/pagos',               admin, c.listarPagos)
r.post  ('/pagos',               admin, c.pagar)
r.delete('/pagos/:lote',         admin, c.anularPagoEquipo)
r.get   ('/sueldos',             super_, s.listar)
r.post  ('/sueldos/:id',         super_, s.cambiar)
r.put   ('/sueldos/:id/periodo', super_, s.ajustar)
r.delete('/sueldos/cambios/:id', super_, s.borrarCambio)
r.delete('/gastos/:id',          staff, c.anularGasto)
r.get   ('/:tipo/:id',           staff, c.verEquipo)
r.put   ('/:tipo/:id',           staff, c.guardarEquipo)
r.get   ('/:tipo/:id/personas',  staff, c.personas)
r.post  ('/:tipo/:id/no-puedo',  staff, c.noPuedo)
r.get   ('/:tipo/:id/gastos',    staff, c.listarGastos)
r.post  ('/:tipo/:id/gastos',    staff, c.cargarGasto)
export default r
