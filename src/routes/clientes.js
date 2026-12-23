// src/routes/clientes.js
import { Router } from 'express'
import { requireAuth, requireRole } from '../middlewares/auth.js'
import {
  listClientes, getCliente,
  getMiPerfil, updateMiPerfil, updatePushToken,
  getMisPropiedades, createPropiedad, updatePropiedad,
  deletePropiedad, getPropiedad, marcarPrincipal,
  crearCliente, actualizarCliente, crearCuenta, asignarTecnico, misAsignados,
  listFinales, guardarFinal, informeProfesional,
} from '../controllers/clientesController.js'

const r = Router()
const admin = requireRole('admin','superadmin')

// Perfil del cliente logueado
r.get  ('/me',                    requireAuth, getMiPerfil)
r.put  ('/me',                    requireAuth, updateMiPerfil)
r.put  ('/me/push-token',         requireAuth, updatePushToken)

// Propiedades del cliente logueado
r.get  ('/me/propiedades',        requireAuth, getMisPropiedades)
r.post ('/me/propiedades',        requireAuth, createPropiedad)
r.put  ('/me/propiedades/:id',    requireAuth, updatePropiedad)
r.delete('/me/propiedades/:id',   requireAuth, deletePropiedad)
r.put  ('/me/propiedades/:id/principal', requireAuth, marcarPrincipal)
r.get  ('/me/propiedades/:id',    requireAuth, getPropiedad)

// Clientes de un profesional (diseñadora, arquitecto...) y todo lo que se les hizo
r.get  ('/me/finales',            requireAuth, listFinales)
r.post ('/me/finales',            requireAuth, guardarFinal)
r.put  ('/me/finales/:finalId',   requireAuth, guardarFinal)
r.get  ('/me/informe',            requireAuth, informeProfesional)
r.get  ('/:id/finales',           requireAuth, admin, listFinales)
r.post ('/:id/finales',           requireAuth, admin, guardarFinal)
r.put  ('/:id/finales/:finalId',  requireAuth, admin, guardarFinal)
r.get  ('/:id/informe',           requireAuth, admin, informeProfesional)

// El técnico: los clientes que le asignaron
r.get  ('/asignados',             requireAuth, requireRole('tecnico', 'relevador'), misAsignados)

// Admin: listar y ver clientes
r.get  ('/',                      requireAuth, admin, listClientes)
r.get  ('/:id',                   requireAuth, admin, getCliente)
// Administración hace de cliente mientras no usa la app
r.post ('/',                      requireAuth, admin, crearCliente)
r.put  ('/:id',                   requireAuth, admin, actualizarCliente)
r.post ('/:id/propiedades',       requireAuth, admin, createPropiedad)
r.put  ('/:id/tecnico',           requireAuth, admin, asignarTecnico)
r.post ('/:id/cuenta',            requireAuth, admin, crearCuenta)

export default r
